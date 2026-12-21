const Notification = require("../models/Notification");
async function notifyProjectDashboard({
    User,
    context,
    project,
    type,
    title,
    message,
    viewName = "",
    recipientIds = [],
    session = null
}) {
    const sender = await User.findById(
        context.userId
    )
    .select("name companyName profilePic companyLogo")
    .session(session)
    .lean();
    const recipients = [
        ...new Set(
            recipientIds
                .filter(Boolean)
                .map(String)
        )
    ]
    .filter(id =>
        id !== String(context.userId)
    )
    .map(userId => ({
        userId,
        isRead: false
    }));
    if (!recipients.length) {
        return {
            success: true,
            recipientCount: 0
        };
    }
    await Notification.create(
        [{
            recipients,
            senderId: context.userId,
            senderName: sender?.companyName || sender?.name || context.userName || "User",
            senderPic: sender?.companyLogo || sender?.profilePic || "",
            type,
            title,
            message,
            projectId: String(project.projectId || project._id),
            viewName,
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
    notifyProjectDashboard
};