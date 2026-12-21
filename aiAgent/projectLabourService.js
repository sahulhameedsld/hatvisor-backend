const mongoose = require("mongoose");
const Attendance = require("../attendanceModle");
const { verifyProjectLabourQR } = require("./projectLabourQRService");
const { getDashboardProject, getProjectLabours, sameId, fail } = require("./projectDashboardService");
const { notifyProjectDashboard } = require("./projectDashboardNotificationService");

/* ================= PROJECT ACCESS ================= */

async function getOwnedProject(args) {
    const result = await getDashboardProject(args);
    const { company, project } = result;
    if (!sameId(project._id, args.projectId) || project.status === "completed") {
        fail("This project cannot be modified", 403);
    }
    const ownerIds = (project.propertyOwners || [])
        .map(owner => String(owner._id || owner.id));
    if (
        ownerIds.includes(String(args.context.companyId)) ||
        ownerIds.includes(String(args.context.userId))
    ) {
        fail("Property owners have read-only access", 403);
    }
    return result;
}

/* ================= VALIDATE LABOUR ================= */

async function getAssignedLabour(args) {
    const { User, context, projectId, body, session } = args;
    await getOwnedProject(args);
    if (!mongoose.isValidObjectId(body.labourId)) {
        fail("Invalid labour ID");
    }
    const labour = await User.findOne({
        _id: body.labourId,
        role: "labour",
        usedBy: String(context.companyId),
        assignType: "project",
        isActiveForVendor: true
    }).session(session);
    if (!labour) {
        fail("Assigned labour not found", 404);
    }
    const project = (labour.projectData || [])
        .find(item =>
            sameId(item.projectId || item._id, projectId) &&
            item.projectLabour?.some(entry =>
                sameId(entry.labourId, labour._id) &&
                entry.inLabour === true
            )
        );
    const entry = project?.projectLabour?.find(
        item =>
            sameId(item.labourId, labour._id) &&
            item.inLabour === true
    );
    if (!entry) {
        fail("Labour is not assigned to this project", 403);
    }
    return {
        labour,
        project,
        entry
    };
}

/* ================= TIME HELPERS ================= */

function currentAttendanceTime() {
    return new Date().toLocaleTimeString(
        "en-US",
        {
            timeZone: "Asia/Kolkata",
            hour: "2-digit",
            minute: "2-digit",
            hour12: true
        }
    );
}

function timeToMinutes(value) {
    const match = String(value || "").match(
        /^(0?[1-9]|1[0-2]):([0-5]\d)\s*(AM|PM)$/i
    );
    if (!match) return null;
    const hour =
        Number(match[1]) % 12 +
        (match[3].toUpperCase() === "PM" ? 12 : 0);
    return hour * 60 + Number(match[2]);
}

/* ================= MANUAL ATTENDANCE ================= */

async function updateLabourAttendance(args) {
    const { context, projectId, body } = args;
    if (body.confirmed !== true) {
        fail("Attendance confirmation required");
    }
    const mode = body.mode || "manual";
    if (!["manual", "qr"].includes(mode)) {
        fail("Invalid attendance mode");
    }
    const automatic = mode === "qr" && body.action === "AUTO";
    let qrPayload = null;
    if (mode === "qr") {
        if (
            !automatic && !mongoose.isValidObjectId(body.labourId)
        ) {
            fail("Select the labour before scanning");
        }
        qrPayload = verifyProjectLabourQR(
            body.qrData,
            automatic ? null : body.labourId
        );
    }
    const requestedAction = body.action;
    if (
        !automatic && !["IN", "OUT", "OT_START", "OT_STOP"]
            .includes(requestedAction)
    ) {
        fail("Invalid attendance action");
    }
    const labourId = automatic
        ? qrPayload.labourId
        : body.labourId;
    const session = await mongoose.startSession();
    let result;
    try {
        await session.withTransaction(async () => {
            const { labour, entry } = await getAssignedLabour({
                ...args,
                body: {
                    ...body,
                    labourId
                },
                session
            });
            const today = new Date()
                .toISOString()
                .split("T")[0];
            const time = currentAttendanceTime();
            let QRScan = null;

            /* ================= QR VALIDATION ================= */

            if (qrPayload) {
                if (
                    qrPayload.exp <= Math.floor(Date.now() / 1000)
                ) {
                    fail("QR code expired", 400);
                }
                QRScan = mongoose.models.LabourQRScan;
                if (!QRScan) {
                    fail("QR attendance service unavailable", 503);
                }
                const usedToken = await QRScan.findOne({
                    _id: qrPayload.jti
                }).session(session);
                if (usedToken) {
                    fail("This QR code has already been used", 409);
                }
                const recentScan = await QRScan.findOne({
                    labourId: labour._id,
                    scannedAt: {
                        $gte: new Date(Date.now() - 60000)
                    }
                }).session(session);
                if (recentScan) {
                    fail("Please wait before scanning this labour again", 409);
                }
            }

            /* ================= NEW ATTENDANCE DAY ================= */

            if (labour.lastUpdateDate !== today) {
                labour.attendanceStatus = "OUT";
                labour.overtime = false;
                labour.actualInTime = "--:--";
                labour.actualOutTime = "--:--";
                labour.otStartTime = "--:--";
                labour.otEndTime = "--:--";
                entry.pActualInTime = "--:--";
                entry.pActualOutTime = "--:--";
                entry.potStartTime = "--:--";
                entry.potEndTime = "--:--";
            }
            const dailyWage = Number(labour.amount || 0);
            const hourlyOTRate = Number(
                labour.overtimeAmount || 0
            );
            if (
                !Number.isFinite(dailyWage) || !Number.isFinite(hourlyOTRate) || dailyWage < 0 || hourlyOTRate < 0
            ) {
                fail("Invalid wage configuration");
            }
            const attendanceFilter = {
                labourId: labour._id,
                date: today
            };
            const existingAttendance =
                await Attendance.findOne(attendanceFilter).session(session);
            if (
                existingAttendance?.vendorId &&
                !sameId(
                    existingAttendance.vendorId,
                    context.companyId
                )
            ) {
                fail("Attendance belongs to another company", 409);
            }

            /* ================= PREVENT DUPLICATE DAILY PAY ================= */

            if (
                existingAttendance &&
                (
                    labour.lastUpdateDate !== today ||
                    timeToMinutes(entry.pActualInTime) === null ||
                    entry.pActualInTime !== labour.actualInTime
                )
            ) {
                fail("Attendance already exists today for another assignment. Start IN on the next attendance day.", 409);
            }
            if (
                !existingAttendance &&
                (
                    labour.attendanceStatus === "IN" ||
                    labour.overtime === true
                )
            ) {
                fail("Attendance record is missing. Check existing attendance before continuing.", 409);
            }

            /* ================= NEXT ATTENDANCE ACTION ================= */

            let expectedAction;
            if (!existingAttendance) {
                expectedAction = "IN";
            } else if (labour.overtime === true) {
                expectedAction = "OT_STOP";
            } else if (
                timeToMinutes(labour.otEndTime) !== null
            ) {
                fail("Today's attendance is already completed", 409);
            } else if (labour.attendanceStatus === "IN") {
                expectedAction = "OUT";
            } else if (
                timeToMinutes(labour.actualOutTime) !== null &&
                timeToMinutes(labour.otStartTime) === null
            ) {
                expectedAction = "OT_START";
            }
            const action = automatic
                ? expectedAction
                : requestedAction;
            if (!expectedAction || action !== expectedAction) {
                fail(
                    expectedAction
                        ? `Current attendance action is ${expectedAction.replace("_", " ")}`
                        : "This attendance action is not available",
                    409
                );
            }
            let attendanceUpdate = {
                labourId: labour._id,
                vendorId: String(context.companyId),
                date: today,
                dailyWage
            };

            /* ================= IN ================= */

            if (action === "IN") {
                if (
                    labour.attendanceStatus === "IN" ||
                    labour.overtime === true
                ) {
                    fail("Labour is already working", 409);
                }
                labour.attendanceStatus = "IN";
                labour.actualInTime = time;
                labour.actualOutTime = "--:--";
                labour.overtime = false;
                labour.otStartTime = "--:--";
                labour.otEndTime = "--:--";
                entry.pActualInTime = time;
                entry.pActualOutTime = "--:--";
                entry.potStartTime = "--:--";
                entry.potEndTime = "--:--";
                attendanceUpdate.otPay = 0;
                attendanceUpdate.totalPay = dailyWage;
            }

            /* ================= OUT ================= */

            if (action === "OUT") {
                if (
                    labour.attendanceStatus !== "IN" || labour.overtime === true
                ) {
                    fail("Labour is not currently IN", 409);
                }
                labour.attendanceStatus = "OUT";
                labour.actualOutTime = time;
                entry.pActualOutTime = time;
            }

            /* ================= OT START ================= */

            if (action === "OT_START") {
                if (
                    labour.overtime === true ||
                    timeToMinutes(labour.actualInTime) === null
                ) {
                    fail("Overtime cannot be started", 409);
                }
                labour.attendanceStatus = "OUT";
                labour.overtime = true;
                labour.otStartTime = time;
                labour.actualOutTime = time;
                entry.potStartTime = time;
                entry.pActualOutTime = time;
            }

            /* ================= OT STOP ================= */

            if (action === "OT_STOP") {
                if (labour.overtime !== true) {
                    fail("Overtime is not active", 409);
                }
                const start = timeToMinutes(
                    labour.otStartTime
                );
                const end = timeToMinutes(time);
                if (start === null || end === null) {
                    fail("Invalid overtime time");
                }
                let minutes = end - start;
                if (minutes < 0) {
                    minutes += 1440;
                }
                const hours = minutes / 60;
                const otPay = hours >= 1
                    ? Math.round(hours * hourlyOTRate)
                    : 0;
                labour.overtime = false;
                labour.attendanceStatus = "OUT";
                labour.otEndTime = time;
                entry.potEndTime = time;
                attendanceUpdate = {
                    ...attendanceUpdate,
                    otPay,
                    totalPay: dailyWage + otPay
                };
            }

            /* ================= SAVE ATTENDANCE ================= */

            labour.lastUpdateDate = today;
            labour.markModified("projectData");
            await labour.save({ session });
            await Attendance.findOneAndUpdate(
                attendanceFilter,
                {
                    $set: attendanceUpdate
                },
                {
                    upsert: true,
                    new: true,
                    session
                }
            );

            /* ================= SAVE QR TOKEN ================= */

            if (qrPayload && QRScan) {
                await QRScan.create(
                    [{
                        _id: qrPayload.jti,
                        labourId: labour._id,
                        operatorId: context.userId,
                        vendorId: String(context.companyId),
                        projectId: String(projectId),
                        action,
                        date: today,
                        time,
                        scannedAt: new Date(),
                        expiresAt: new Date(
                            Date.now() +
                            2 * 24 * 60 * 60 * 1000
                        )
                    }],
                    { session }
                );
            }
            result = {
                success: true,
                action,
                time,
                message: `${action.replace("_", " ")} registered successfully`,
                answer: `${labour.name} — ${action.replace("_", " ")} registered successfully at ${time}.`,
                labour: {
                    labourId: String(labour._id),
                    name: labour.name,
                    profilePic: labour.profilePic,
                    attendanceStatus: labour.attendanceStatus,
                    overtime: labour.overtime,
                    actualInTime: labour.actualInTime,
                    actualOutTime: labour.actualOutTime,
                    otStartTime: labour.otStartTime,
                    otEndTime: labour.otEndTime
                }
            };
        });
        return result;
    } finally {
        await session.endSession();
    }
}

/* ================= REMOVE PROJECT LABOUR ================= */

async function removeProjectLabour(args) {
    const { User, projectId, body } = args;
    if (body.confirmed !== true) {
        fail("Removal confirmation required");
    }
    const session = await mongoose.startSession();
    let result;
    try {
        await session.withTransaction(async () => {
            const { labour, entry } =
                await getAssignedLabour({
                    ...args,
                    session
                });
            if (
                labour.attendanceStatus === "IN" ||
                labour.overtime === true
            ) {
                fail("Complete attendance or overtime before removing this labour", 409);
            }
            entry.inLabour = false;
            labour.attendanceStatus = "OUT";
            labour.currentProjectName = "";
            labour.markModified("projectData");
            await labour.save({ session });
            await User.updateMany(
                {
                    _id: {
                        $ne: labour._id
                    },
                    "projectData.projectId": projectId
                },
                {
                    $set: {
                        "projectData.$[p].projectLabour.$[l].inLabour": false
                    }
                },
                {
                    session,
                    arrayFilters: [
                        {
                            "p.projectId": projectId
                        },
                        {
                            "l.labourId": labour._id
                        }
                    ]
                }
            );
            result = {
                success: true,
                labourId: String(labour._id),
                answer: `${labour.name} removed from this project successfully. The labour account has been retained.`
            };
        });
        return result;
    } finally {
        await session.endSession();
    }
}

/* ================= TRANSFER PROJECT LABOUR ================= */

async function transferProjectLabour(args) {
    const { User, projectId, body } = args;
    if (body.confirmed !== true) {
        fail("Transfer confirmation required");
    }
    const destinationProjectId = body.destinationProjectId;
    if (
        !mongoose.isValidObjectId(destinationProjectId) ||
        sameId(projectId, destinationProjectId)
    ) {
        fail("Select a different destination project");
    }
    const session = await mongoose.startSession();
    let result;
    try {
        await session.withTransaction(async () => {
            const { labour, entry } =
                await getAssignedLabour({
                    ...args,
                    session
                });
            const { project: destination } =
                await getOwnedProject({
                    ...args,
                    projectId: destinationProjectId,
                    session
                });
            if (
                labour.attendanceStatus === "IN" ||
                labour.overtime === true
            ) {
                fail("Complete current attendance before transferring", 409);
            }
            const activeElsewhere =
                (labour.projectData || []).some(item =>
                    !sameId(
                        item.projectId || item._id,
                        projectId
                    ) &&
                    (item.projectLabour || []).some(record =>
                        sameId(record.labourId, labour._id) &&
                        record.inLabour === true
                    )
                );
            if (activeElsewhere) {
                fail("Labour has another active project assignment", 409);
            }
            const today = new Date()
                .toISOString()
                .split("T")[0];
            const dailyRecord = await Attendance.findOne({
                labourId: labour._id,
                date: today
            })
                .session(session)
                .lean();
            const canStartAttendance = !dailyRecord;
            entry.inLabour = false;
            const newEntry = {
                labourId: labour._id,
                inLabour: true,
                assignedAt: new Date(),
                pActualInTime: "--:--",
                pActualOutTime: "--:--",
                potStartTime: "--:--",
                potEndTime: "--:--"
            };
            const existingDestination = (labour.projectData || []).find(item =>
                sameId(
                    item.projectId || item._id,
                    destinationProjectId
                )
            );
            if (existingDestination) {
                existingDestination.projectName = destination.projectName;
                existingDestination.projectLabour =
                    (existingDestination.projectLabour || [])
                        .filter(item =>
                            !sameId(item.labourId, labour._id)
                        );
                existingDestination.projectLabour.push(
                    newEntry
                );
            } else {
                labour.projectData.push({
                    projectId: destinationProjectId,
                    projectName: destination.projectName,
                    projectLabour: [newEntry]
                });
            }
            labour.currentProjectName = destination.projectName;
            labour.attendanceStatus = "OUT";
            if (canStartAttendance) {
                labour.actualInTime = "--:--";
                labour.actualOutTime = "--:--";
                labour.otStartTime = "--:--";
                labour.otEndTime = "--:--";
            }
            labour.markModified("projectData");
            await labour.save({ session });
            await User.updateMany(
                {
                    _id: {
                        $ne: labour._id
                    },
                    "projectData.projectId": projectId
                },
                {
                    $set: {
                        "projectData.$[p].projectLabour.$[l].inLabour": false
                    }
                },
                {
                    session,
                    arrayFilters: [
                        {
                            "p.projectId": projectId
                        },
                        {
                            "l.labourId": labour._id
                        }
                    ]
                }
            );
            const destinationFilter = {
                _id: {
                    $ne: labour._id
                },
                "projectData.projectId": destinationProjectId
            };
            const destinationOptions = {
                session,
                arrayFilters: [{
                    "p.projectId": destinationProjectId
                }]
            };
            await User.updateMany(
                destinationFilter,
                {
                    $pull: {
                        "projectData.$[p].projectLabour": {
                            labourId: labour._id
                        }
                    }
                },
                destinationOptions
            );
            await User.updateMany(
                destinationFilter,
                {
                    $push: {
                        "projectData.$[p].projectLabour": newEntry
                    }
                },
                destinationOptions
            );
            const destinationLabours = await getProjectLabours({
                ...args,
                projectId: destinationProjectId,
                session
            });
            const count = destinationLabours.count;
            await notifyProjectDashboard({
                User,
                context: args.context,
                project: destination,
                type: "labour_assigned",
                title: "Project Transfer",
                message: `You have been transferred to ${destination.projectName}.`,
                recipientIds: [labour._id],
                session
            });
            result = {
                success: true,
                labourId: String(labour._id),
                destinationProjectId,
                destinationProjectName: destination.projectName,
                count,
                canStartAttendance,
                answer: `${labour.name} transferred successfully to ${destination.projectName}. Total assigned labours: ${count}.` +
                    (
                        canStartAttendance
                            ? ""
                            : " Today's existing attendance and pay are preserved. New project IN is available on the next attendance day."
                    )
            };
        });
        return result;
    } finally {
        await session.endSession();
    }
}

/* ================= EXPORTS ================= */

module.exports = {
    getAssignedLabour,
    updateLabourAttendance,
    removeProjectLabour,
    transferProjectLabour
};