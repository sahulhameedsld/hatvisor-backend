const mongoose = require("mongoose");
const Attendance = require("../attendanceModle");
const { listProjects } = require("./projectService");
const VIEWS = ["frontView", "backView", "leftView", "rightView", "ceilingView", "floorView"];
const sameId = (a, b) => String(a || "") === String(b || "");
function fail(message, status = 400) {
    const error = new Error(message);
    error.status = status;
    throw error;
}
function objectId(value) {
    if (!mongoose.isValidObjectId(value)) {
        fail("Invalid ID");
    }
    return new mongoose.Types.ObjectId(value);
}

/* ================= PROJECT ACCESS ================= */

async function getDashboardProject({User, context, projectId, session = null}) {
    objectId(projectId);
    const result = await listProjects({User, context, session});
    const allowed = result.projects.some(
        project => sameId(project.projectId, projectId)
    );
    if (!allowed) {
        fail("Project access denied", 403);
    }
    const company = await User.findOne({
        _id: context.companyId,
        role: "company"
    })
    .select("_id companyName companyLogo projectData supplyData")
    .session(session);
    if (!company) {
        fail("Company not found", 404);
    }
    const project = company.projectData.find(
        item => sameId(item.projectId || item._id, projectId) && item.inProject === true
    );
    if (!project) {
        fail("Project not found", 404);
    }
    return {
        company,
        project
    };
}

/* ================= PROJECT WRITE ACCESS ================= */

async function getWritableDashboardProject(args) {
    const result = await getDashboardProject(args);
    const { project } = result;
    if (!sameId(project._id, args.projectId)) {
        fail("You do not own this project", 403);
    }
    if (project.status === "completed") {
        fail("Completed projects cannot be modified here", 409);
    }
    return result;
}

/* ================= TASK MEDIA ================= */

async function getTaskMedia(args) {
    const { project } = await getDashboardProject(args);
    return {
        success: true,
        projectName: project.projectName,
        projectId: String(project.projectId || project._id),
        views: VIEWS.map(viewName => {
            const media = project.taskMedia?.[viewName];
            return {
                viewName,
                url: media?.url || "",
                fileType: media?.fileType || "image",
                likeCount: media?.likedBy?.length || 0,
                liked: Boolean(
                    media?.likedBy?.some(
                        item => sameId(
                            item.userId,
                            args.context.userId
                        )
                    )
                ),
                comments: media?.comments || []
            };
        })
    };
}

/* ================= PROJECT LABOURS ================= */

async function getProjectLabours(args) {
    const { User, context, projectId } = args;
    const { project } = await getDashboardProject(args);
    const labours = await User.find({
        role: "labour",
        usedBy: String(context.companyId),
        assignType: "project",
        isActiveForVendor: true,
        projectData: {
            $elemMatch: {
                projectId: objectId(projectId),
                "projectLabour.inLabour": true
            }
        }
    })
    .select(
        "_id name phone profilePic jobRole " +
        "attendanceStatus actualInTime actualOutTime " +
        "overtime otStartTime otEndTime " +
        "lastUpdateDate projectData"
    )
    .session(args.session || null)
    .lean();
    const activeLabours = labours.filter(labour =>
        labour.projectData?.some(item =>
            sameId(item.projectId, projectId) &&
            item.projectLabour?.some(entry =>
                sameId(entry.labourId, labour._id) &&
                entry.inLabour === true
            )
        )
    );
    const today = new Date()
        .toISOString()
        .split("T")[0];
    const dailyRecords = await Attendance.find({
        labourId: {
            $in: activeLabours.map(labour => labour._id)
        },
        date: today
    })
        .select("labourId vendorId")
        .session(args.session || null)
        .lean();
    const ledger = new Map(
        dailyRecords.map(item => [
            String(item.labourId),
            item
        ])
    );
    const cards = activeLabours.map(labour => {
        const isToday = labour.lastUpdateDate === today;
        const assignedProject = labour.projectData.find(
            item =>
                sameId(item.projectId, projectId) &&
                item.projectLabour?.some(entry =>
                    sameId(entry.labourId, labour._id) &&
                    entry.inLabour === true
                )
        );
        const record = assignedProject.projectLabour.find(
            item =>
                sameId(item.labourId, labour._id) &&
                item.inLabour === true
        );
        const daily = ledger.get(String(labour._id));
        const hasTime = value =>
            /^(0?[1-9]|1[0-2]):[0-5]\d\s*(AM|PM)$/i
                .test(value || "");
        const recordedHere = Boolean(
            daily &&
            isToday &&
            (
                !daily.vendorId || sameId(daily.vendorId, context.companyId)
            ) &&
            hasTime(record.pActualInTime) &&
            record.pActualInTime === labour.actualInTime
        );
        const attendanceBlocked = Boolean(
            daily && !recordedHere
        );
        const working = isToday && labour.attendanceStatus === "IN";
        const overtime = isToday && labour.overtime === true;
        const nextAttendanceAction = attendanceBlocked ||
            (!daily && (working || overtime))
                ? ""
                : !daily
                    ? "IN"
                    : overtime
                        ? "OT_STOP"
                        : hasTime(labour.otEndTime)
                            ? ""
                            : working
                                ? "OUT"
                                : hasTime(labour.actualOutTime) &&
                                  !hasTime(labour.otStartTime)
                                    ? "OT_START"
                                    : "";
        return {
            labourId: String(labour._id),
            name: labour.name,
            phone: labour.phone,
            profilePic: labour.profilePic || "",
            jobRole: labour.jobRole || "",
            attendanceStatus:
                recordedHere && working
                    ? "IN"
                    : "OUT",
            actualInTime:
                recordedHere
                    ? record.pActualInTime
                    : "--:--",
            actualOutTime:
                recordedHere
                    ? record.pActualOutTime || "--:--"
                    : "--:--",
            overtime: recordedHere && overtime,
            otStartTime:
                recordedHere
                    ? record.potStartTime || "--:--"
                    : "--:--",
            otEndTime:
                recordedHere
                    ? record.potEndTime || "--:--"
                    : "--:--",
            attendanceBlocked,
            nextAttendanceAction,
            canMove:
                !working &&
                !overtime &&
                labour.attendanceStatus !== "IN" &&
                labour.overtime !== true,
            assignedAt: record.assignedAt
        };
    });
    cards.sort(
        (a, b) =>
            new Date(b.assignedAt || 0) -
            new Date(a.assignedAt || 0)
    );
    return {
        success: true,
        projectName: project.projectName,
        projectId: String(project.projectId || project._id),
        count: cards.length,
        labours: cards
    };
}

/* ================= PROJECT EMPLOYEES ================= */

async function getProjectEmployees(args) {
    const { User, context, projectId } = args;
    const { project } = await getDashboardProject(args);
    const employees = await User.find({
        $or: [
            {
                _id: context.companyId
            },
            {
                usedBy: String(context.companyId),
                isActiveForVendor: true
            }
        ],
        role: {
            $ne: "labour"
        },
        projectData: {
            $elemMatch: {
                projectId: objectId(projectId),
                inProject: true
            }
        }
    })
    .select("_id name phone profilePic designation " + "subRole role companyName companyLogo")
    .lean();
    return {
        success: true,
        projectName: project.projectName,
        count: employees.length,
        employees: employees.map(employee => ({
            employeeId: String(employee._id),
            name: employee.companyName || employee.name,
            phone: employee.phone || "",
            profilePic: employee.companyLogo || employee.profilePic || "",
            designation: employee.designation || employee.subRole || "",
            role: employee.role,
            removable: employee.role === "customer" && sameId(project._id, projectId) && project.status !== "completed" && !sameId(employee._id, context.userId)
        }))
    };
}

/* ================= REMOVE PROJECT EMPLOYEE ================= */

async function removeProjectEmployee(args) {
    const {User, context, projectId, body} = args;
    if (body.confirmed !== true) {
        fail("Employee removal confirmation required");
    }
    const employeeId = objectId(body.employeeId);
    if (sameId(employeeId, context.companyId) || sameId(employeeId, context.userId)) {
        fail("This employee cannot be removed");
    }
    const session = await mongoose.startSession();
    try {
        await session.withTransaction(async () => {
            await getWritableDashboardProject({
                ...args,
                session
            });
            const result = await User.updateOne(
                {
                    _id: employeeId,
                    role: "customer",
                    usedBy: String(context.companyId),
                    isActiveForVendor: true,
                    projectData: {
                        $elemMatch: {
                            projectId: objectId(projectId),
                            inProject: true
                        }
                    }
                },
                {
                    $set: {
                        "projectData.$[p].inProject": false
                    }
                },
                {
                    session,
                    arrayFilters: [{
                        "p.projectId": objectId(projectId)
                    }]
                }
            );
            if (!result.modifiedCount) {
                fail("Employee is not assigned to this project", 404);
            }
        });
        return {
            success: true,
            answer: "Employee removed from the project successfully."
        };
    } finally {
        await session.endSession();
    }
}

/* ================= PROJECT STOCK ================= */

async function getProjectStock(args) {
    const { company, project } = await getDashboardProject(args);
    const supplies = company.supplyData || [];
    return {
        success: true,
        projectName: project.projectName,
        stock: (project.materialStock || []).map(item => {
            const supply = supplies.find(entry =>
                sameId(entry._id, item._id)
            );
            return {
                stockItemId: String(item._id),
                materialId: String(item.materialId || ""),
                materialName: item.materialName,
                qty: item.qty,
                images: item.images || [],
                suppliedDate: item.suppliedDate,
                reOrder: item.reOrder === true,
                note: item.note || "",
                dispatchStatus: supply?.dispatchStatus || "unknown"
            };
        })
    };
}

/* ================= PROJECT INFO ================= */

async function getProjectInfo(args) {
    const { project } = await getDashboardProject(args);
    const role = String(args.context.role || "")
        .trim()
        .toLowerCase();
    const subRole = String(args.context.subRole || "")
        .trim()
        .toLowerCase()
        .replace(/\s/g, "");
    const canEdit = role === "company" ||
        (
            role === "customer" &&
            ["superadmin", "admin"].includes(subRole)
        );
    return {
        success: true,
        editable:
            canEdit &&
            sameId(project._id, args.projectId) &&
            project.status !== "completed",
        project: {
            projectId: String(project.projectId || project._id),
            projectName: project.projectName,
            cover: project.cover || "",
            status: project.status,
            propertyDetails: project.propertyDetails || {},
            propertyOwners: project.propertyOwners || [],
            supportSources: project.supportSources || []
        }
    };
}

module.exports = {
    VIEWS,
    sameId,
    fail,
    objectId,
    getDashboardProject,
    getWritableDashboardProject,
    getTaskMedia,
    getProjectLabours,
    getProjectEmployees,
    removeProjectEmployee,
    getProjectStock,
    getProjectInfo
};