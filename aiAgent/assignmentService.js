const mongoose = require("mongoose");
const AIRecruitment = require("./recruitmentModel");
const Notification = require("../models/Notification");
const Attendance = require("../attendanceModle");

function assignmentError(message, status = 400) {
    const error = new Error(message);
    error.status = status;
    return error;
}

function projectKey(project) {
    return String(project.projectId || project._id);
}

function formatTime(value) {
    if (typeof value !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
        throw assignmentError("Enter a valid working time");
    }
    const [hour, minute] = value.split(":").map(Number);
    return `${String(hour % 12 || 12).padStart(2, "0")}:${String(minute).padStart(2, "0")} ${hour >= 12 ? "PM" : "AM"}`;
}

/* ================= AVAILABLE LABOUR ================= */

async function verifyAvailableWorker({User, context, recruitmentId, labourId, session}) {
    if (!mongoose.isValidObjectId(recruitmentId) || !mongoose.isValidObjectId(labourId)) {
        throw assignmentError("Invalid recruitment or labour");
    }
    const recruitment = await AIRecruitment.findOne({
        _id: recruitmentId,
        companyId: context.companyId,
        createdBy: context.userId,
        status: { $in: ["active", "completed"] },
        expiresAt: { $gt: new Date() },
        labours: {
            $elemMatch: {
                labourId: String(labourId),
                messageStatus: "sent",
                replyStatus: "available"
            }
        }
    }).session(session || null);
    if (!recruitment) {
        throw assignmentError("Valid labour availability reply not found", 409);
    }
    const labour = await User.findOne({
        _id: labourId,
        role: "labour",
        attendanceStatus: "OUT",
        overtime: { $ne: true },
        assignType: { $in: ["", null, "removed"] },
        usedBy: { $in: ["", null, context.companyId] },
        "supplyData.dispatchStatus": { $ne: "shipped" }
    }).session(session || null);
    if (!labour) {
        throw assignmentError("Worker is no longer available for assignment", 409);
    }
    const alreadyAttended = await Attendance.exists({
        labourId: labour._id,
        date: new Date().toISOString().split("T")[0]
    }).session(session || null);
    if (
        alreadyAttended ||
        (labour.projectData || []).some(p =>
            (p.projectLabour || []).some(e =>
                String(e.labourId) === String(labour._id) &&
                e.inLabour === true
            )
        )
    ) {
        throw assignmentError("Release active assignment or wait for the next attendance day.", 409);
    }
    return labour;
}

/* ================= PROJECT OPTIONS ================= */

async function getAssignmentProjects({User, context, session}) {
    const company = await User.findOne({
        _id: context.companyId,
        role: "company"
    })
        .select("projectData")
        .session(session || null)
        .lean();
    if (!company) {
        throw assignmentError("Company not found", 404);
    }
    const operator = await User.findById(context.userId)
        .select("role projectData")
        .session(session || null)
        .lean();
    if (!operator) {
        throw assignmentError("Operator not found", 403);
    }
    return (company.projectData || [])
    .filter(project => {
        if (project.status !== "onprogress" || project.inProject === false) {
            return false;
        }
        if (operator.role === "company") {
            return true;
        }
        return (operator.projectData || []).some(
            item =>
                projectKey(item) === projectKey(project) &&
                item.inProject === true
        );
    })
    .filter(project =>
        !(project.propertyOwners || []).some(
            owner =>
                String(owner._id || owner.id) ===
                String(context.userId)
        )
    )
    .map(project => ({
        projectId: projectKey(project),
        projectName: project.projectName
    }));
}

/* ================= ASSIGNMENT OPTIONS ================= */

async function getAssignmentOptions({User, context, recruitmentId, labourId}) {
    const labour = await verifyAvailableWorker({
        User,
        context,
        recruitmentId,
        labourId
    });
    const projects = await getAssignmentProjects({
        User,
        context
    });
    return {
        success: true,
        labour: {
            labourId: String(labour._id),
            name: labour.name,
            jobRole: labour.jobRole
        },
        projects
    };
}

/* ================= CONFIRM ASSIGNMENT ================= */

async function assignAvailableWorker({User, context, body, selectWorker = verifyAvailableWorker}) {
    const {
        recruitmentId,
        labourId,
        assignType,
        projectId,
        paymentType,
        amount,
        startTime,
        endTime,
        overtimeAmount,
        confirmed
    } = body || {};
    if (confirmed !== true) {
        throw assignmentError("Assignment confirmation required");
    }
    if (!["project", "enterprise"].includes(assignType)) {
        throw assignmentError("Select Project or Enterprise");
    }
    if (!["Day", "Monthly"].includes(paymentType)) {
        throw assignmentError("Select a valid payment type");
    }
    if (amount === "" || amount == null || !Number.isFinite(Number(amount)) || Number(amount) <= 0) {
        throw assignmentError("Enter a valid salary amount");
    }
    if (overtimeAmount === "" || overtimeAmount == null || !Number.isFinite(Number(overtimeAmount)) || Number(overtimeAmount) < 0) {
        throw assignmentError("Enter a valid overtime rate");
    }
    const formattedStart = formatTime(startTime);
    const formattedEnd = formatTime(endTime);
    if (startTime === endTime) {
        throw assignmentError("Start time and end time cannot be the same");
    }
    const dailyWage = paymentType === "Monthly"
        ? Number((Number(amount) / 30).toFixed(2))
        : Number(amount);
    const session = await mongoose.startSession();
    let result;
    try {
        await session.withTransaction(async () => {
            const labour = await selectWorker({
                User,
                context,
                recruitmentId,
                labourId,
                session
            });
            let selectedProject = null;
            if (assignType === "project") {
                const projects = await getAssignmentProjects({
                    User,
                    context,
                    session
                });
                selectedProject = projects.find(
                    project => project.projectId === String(projectId)
                );
                if (!selectedProject) {
                    throw assignmentError("Project is not available or access denied", 403);
                }
            }
            const today = new Date()
                .toISOString()
                .split("T")[0];
            const workerId = String(labour._id);
            const assignedAt = new Date();
            /* Disable previous project assignments */
            for (const project of labour.projectData || []) {
                for (const entry of project.projectLabour || []) {
                    if (String(entry.labourId) === workerId) {
                        entry.inLabour = false;
                    }
                }
            }
            /* Common assignment fields */
            labour.assignType = assignType;
            labour.paymentType = paymentType;
            labour.amount = dailyWage;
            labour.startTime = formattedStart;
            labour.endTime = formattedEnd;
            labour.overtimeAmount = Number(overtimeAmount);
            labour.usedBy = context.companyId;
            labour.isActiveForVendor = true;
            labour.attendanceStatus = "OUT";
            labour.overtime = false;
            labour.lastUpdateDate = today;
            labour.actualInTime = "--:--";
            labour.actualOutTime = "--:--";
            labour.otStartTime = "--:--";
            labour.otEndTime = "--:--";
            const creator = labour.createdBy &&
                mongoose.isValidObjectId(labour.createdBy)
                ? await User.findById(labour.createdBy)
                    .select("_id")
                    .session(session)
                : null;
            if (!creator) {
                labour.createdBy = context.companyId;
            }
            /* Disable previous project copies */
            await User.updateMany(
                {
                    _id: { $ne: labour._id },
                    "projectData.projectLabour.labourId": workerId
                },
                {
                    $set: {
                        "projectData.$[].projectLabour.$[entry].inLabour": false
                    }
                },
                {
                    arrayFilters: [
                        { "entry.labourId": workerId }
                    ],
                    session
                }
            );
            /* Project assignment */
            if (assignType === "project") {
                const entry = {
                    labourId: workerId,
                    labourName: labour.name || "Labour",
                    inLabour: true,
                    pActualInTime: "--:--",
                    pActualOutTime: "--:--",
                    potStartTime: "--:--",
                    potEndTime: "--:--",
                    assignedAt: assignedAt.toISOString(),
                    date: today
                };
                const existingProject = labour.projectData.find(
                    project =>
                        projectKey(project) ===
                        selectedProject.projectId
                );
                if (existingProject) {
                    existingProject.projectName = selectedProject.projectName;
                    existingProject.projectLabour = (existingProject.projectLabour || [])
                        .filter(item => String(item.labourId) !== workerId);
                    existingProject.projectLabour.push(entry);
                } else {
                    labour.projectData.push({
                        projectId: selectedProject.projectId,
                        projectName: selectedProject.projectName,
                        projectLabour: [entry]
                    });
                }
                labour.currentProjectName = selectedProject.projectName;
                const projectObjectId = new mongoose.Types.ObjectId(selectedProject.projectId);
                const projectFilter = {
                    _id: { $ne: labour._id },
                    $or: [
                        {
                            "projectData.projectId": selectedProject.projectId
                        },
                        {
                            "projectData._id": projectObjectId
                        }
                    ]
                };
                const arrayFilters = [{
                    $or: [
                        {
                            "project.projectId": selectedProject.projectId
                        },
                        {
                            "project._id": projectObjectId
                        }
                    ]
                }];
                await User.updateMany(
                    projectFilter,
                    {
                        $pull: {
                            "projectData.$[project].projectLabour": {
                                labourId: workerId
                            }
                        }
                    },
                    { arrayFilters, session }
                );
                await User.updateMany(
                    projectFilter,
                    {
                        $push: {
                            "projectData.$[project].projectLabour": entry
                        }
                    },
                    { arrayFilters, session }
                );
            } else {
                labour.currentProjectName = "";
            }
            labour.markModified("projectData");
            await labour.save({ session });
            if (recruitmentId) await AIRecruitment.updateOne(
                {
                    _id: recruitmentId,
                    companyId: context.companyId,
                    createdBy: context.userId,
                    "labours.labourId": workerId
                },
                {
                    $set: {
                        "labours.$.assignedProjectId":
                            selectedProject?.projectId || "",
                        "labours.$.assignedAt": assignedAt
                    }
                },
                { session }
            );

            /* ================= LABOUR ASSIGNMENT NOTIFICATION ================= */

            const sender = await User.findById(context.userId)
                .select("name companyName profilePic companyLogo")
                .session(session)
                .lean();
            await Notification.create(
                [{
                    recipients: [{
                        userId: labour._id,
                        isRead: false
                    }],
                    senderId: context.userId,
                    senderName: sender?.companyName || sender?.name || context.companyName,
                    senderPic: sender?.companyLogo || sender?.profilePic || "",
                    type: "labour_assigned",
                    title: "New Work Assignment",
                    message: assignType === "project"
                        ? `You have been assigned to ${selectedProject.projectName} by ${context.companyName}.`
                        : `You have been assigned to Enterprise by ${context.companyName}.`,
                    projectId: selectedProject?.projectId || "",
                    createdAt: new Date()
                }],
                { session }
            );
            result = {
                success: true,
                action: "ASSIGN_LABOUR",
                status: "completed",
                answer: assignType === "project"
                    ? `${labour.name} assigned successfully to ${selectedProject.projectName}.`
                    : `${labour.name} assigned successfully to Enterprise.`,
                data: {
                    labourId: workerId,
                    name: labour.name,
                    assignType,
                    projectId: selectedProject?.projectId || "",
                    projectName: selectedProject?.projectName || "",
                    paymentType,
                    amount: Number(amount),
                    dailyWage,
                    startTime,
                    endTime,
                    overtimeAmount: Number(overtimeAmount)
                }
            };
        });
        return result;
    } finally {
        await session.endSession();
    }
}
module.exports = {
    getAssignmentOptions,
    getAssignmentProjects,
    verifyAvailableWorker,
    assignAvailableWorker
};