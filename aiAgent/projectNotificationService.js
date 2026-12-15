const Notification = require("../models/Notification");

/* ================= PROJECT CREATION NOTIFICATION ================= */

async function notifyProjectCreated({User, context, project, session}) {
    const companyId = String(context.companyId);
    const company = await User.findOne({
        _id: companyId,
        role: "company"
    })
    .select("_id companyName companyLogo")
    .session(session)
    .lean();
    if (!company) {
        throw new Error("Company not found");
    }

    /* ================= ACTIVE COMPANY EMPLOYEES ================= */

    const employees = await User.find({
        usedBy: companyId,
        isActiveForVendor: true,
        role: {
            $ne: "labour"
        }
    })
    .select("_id")
    .session(session)
    .lean();

    /* ================= UNIQUE RECIPIENTS ================= */

    const recipientIds = [
        ...new Set([
            companyId,
            ...employees.map(employee =>
                String(employee._id)
            )
        ])
    ];

    const recipients = recipientIds.map(userId => ({
        userId,
        isRead: false
    }));

    /* ================= CREATE NOTIFICATION ================= */

    await Notification.create(
        [{
            recipients,
            senderId: context.userId,
            senderName: company.companyName || context.companyName,
            senderPic: company.companyLogo || "",
            type: "project_assigned",
            title: "New Project Created",
            message: `${project.projectName} has been created by ${context.userName}.`,
            projectId: String(project.projectId || project._id),
            viewName: "project",
            createdAt: new Date()
        }],
        { session }
    );

    return {
        success: true,
        recipientCount: recipients.length
    };
}

module.exports = {
    notifyProjectCreated
};