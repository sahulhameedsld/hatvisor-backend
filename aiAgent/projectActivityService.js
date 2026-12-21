const Notification = require("../models/Notification");
const AIRecruitment = require("./recruitmentModel");
const { listProjects } = require("./projectService");
const { getProjectLabours } = require("./projectDashboardService");

const ACTIVITY_TYPES = [
    "task_like", "task_comment", "task_media_upload", "material_reorder"
];

async function getProjectActivity({ User, context }) {
    const { projects } = await listProjects({ User, context });
    const byId = new Map(projects.map(p => [String(p.projectId), p]));
    const rows = await Notification.find({
        "recipients.userId": context.userId,
        type: { $in: ACTIVITY_TYPES },
        projectId: { $in: [...byId.keys()] }
    }).sort({ createdAt: -1 }).limit(100).lean();
    return rows.map(row => ({
        id: String(row._id),
        type: "project",
        notificationType: row.type,
        title: `${byId.get(String(row.projectId)).projectName} — ${row.title}`,
        message: row.message,
        projectId: String(row.projectId),
        projectName: byId.get(String(row.projectId)).projectName,
        tab: row.type === "material_reorder" ? "stock" : "tasks",
        viewName: row.viewName || "",
        status: row.recipients.find(r => String(r.userId) === context.userId)?.isRead
            ? "read" : "unread",
        createdAt: row.createdAt
    }));
}

async function getRecentAssignment({ User, context }) {
    const { projects } = await listProjects({ User, context });
    const byId = new Map(projects.filter(p => p.status !== "completed")
        .map(p => [String(p.projectId), p]));
    const recent = await AIRecruitment.aggregate([
        { $match: { companyId: context.companyId, createdBy: context.userId } },
        { $unwind: "$labours" },
        { $match: {
            "labours.assignedProjectId": { $in: [...byId.keys()] },
            "labours.assignedAt": { $type: "date" }
        } },
        { $sort: { "labours.assignedAt": -1 } },
        { $limit: 30 },
        { $project: { _id: 0, labourId: "$labours.labourId",
            projectId: "$labours.assignedProjectId", assignedAt: "$labours.assignedAt" } }
    ]);
    for (const row of recent) {
        const result = await getProjectLabours({ User, context, projectId: row.projectId });
        const labour = result.labours.find(l =>
            l.labourId === row.labourId && new Date(l.assignedAt).getTime() === new Date(row.assignedAt).getTime());
        if (labour) return { success: true, project: byId.get(row.projectId), labour };
    }
    // Legacy AI assignments made before metadata was introduced.
    const rows = await Notification.find({
        senderId: context.userId,
        type: "labour_assigned",
        title: "New Work Assignment",
        projectId: { $in: [...byId.keys()] }
    }).sort({ createdAt: -1 }).limit(30).lean();
    for (const row of rows) {
        const projectId = String(row.projectId);
        const result = await getProjectLabours({ User, context, projectId });
        const ids = new Set(row.recipients.map(r => String(r.userId)));
        const labour = result.labours.find(l => ids.has(l.labourId));
        if (labour) return { success: true, project: byId.get(projectId), labour };
    }
    return { success: true, project: null, labour: null };
}

module.exports = { getProjectActivity, getRecentAssignment };
