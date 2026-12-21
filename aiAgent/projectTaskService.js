const mongoose = require("mongoose");
const {VIEWS, sameId, fail, getDashboardProject, getWritableDashboardProject} = require("./projectDashboardService");
const { notifyProjectDashboard } = require("./projectDashboardNotificationService");
const path = require("path");
const {
    deleteProjectMedia
} = require("./projectMediaUpload");
/* ================= TASK INTERACTION ================= */

async function updateTaskInteraction(args) {
    const {User, context, projectId, body} = args;
    const {viewName, operation, text, replyTo} = body;
    if (!VIEWS.includes(viewName)) {
        fail("Invalid task view");
    }
    if (!["like", "comment"].includes(operation)) {
        fail("Invalid task operation");
    }
    const session = await mongoose.startSession();
    try {
        let answer = "";
        await session.withTransaction(async () => {
            const { company, project } = await getDashboardProject({
                ...args,
                session
            });
            const media = project.taskMedia?.[viewName];
            if (!media?.url) {
                fail("Task media is not available", 404);
            }
            const actor = await User.findById(
                context.userId
            )
            .select("name companyName profilePic companyLogo")
            .session(session)
            .lean();
            if (!actor) {
                fail("User not found", 404);
            }
            const actorName = actor.companyName || actor.name || "User";
            const recipients = [String(context.companyId)];
            let notificationType = "";
            let notificationTitle = "";
            let notificationMessage = "";

            /* ================= LIKE ================= */

            if (operation === "like") {
                const index = media.likedBy.findIndex(
                    item => sameId(item.userId, context.userId)
                );
                if (index >= 0) {
                    media.likedBy.splice(index, 1);
                    answer = "Task like removed.";
                } else {
                    media.likedBy.push({
                        userId: context.userId
                    });
                    answer = "Task liked successfully.";
                    notificationType = "task_like";
                    notificationTitle = "New Task Like";
                    notificationMessage = `${actorName} liked a task in ${project.projectName}.`;
                }
            }

            /* ================= COMMENT ================= */

            if (operation === "comment") {
                let comment = String(text || "").trim();
                if (!comment || comment.length > 2000) {
                    fail("Enter a valid comment");
                }
                if (replyTo) {
                    const original = media.comments.find(item =>
                        sameId(item._id, replyTo)
                    );
                    if (!original) {
                        fail("Comment not found", 404);
                    }
                    comment = `@${original.userName} ${comment}`;
                    recipients.push(
                        String(original.userId)
                    );
                }
                media.comments.push({
                    userId: context.userId,
                    text: comment,
                    userName: actorName,
                    userPic: actor.companyLogo || actor.profilePic || "",
                    createdAt: new Date()
                });
                answer = replyTo
                    ? "Reply posted successfully."
                    : "Comment posted successfully.";
                notificationType = "task_comment";
                notificationTitle = replyTo
                    ? "New Task Comment Reply"
                    : "New Task Comment";
                notificationMessage = `${actorName}: ${comment}`;
            }
            company.markModified("projectData");
            await company.save({ session });

            /* ================= SYNC TASK COPIES ================= */

            await User.updateMany(
                {
                    _id: {
                        $ne: company._id
                    },
                    "projectData.projectId": project.projectId || project._id
                },
                {
                    $set: {
                        [`projectData.$[p].taskMedia.${viewName}`]:
                            media.toObject
                                ? media.toObject()
                                : media
                    }
                },
                {
                    session,
                    arrayFilters: [{
                        "p.projectId": project.projectId || project._id
                    }]
                }
            );

            /* ================= NOTIFICATION ================= */

            if (notificationType) {
                await notifyProjectDashboard({
                    User,
                    context,
                    project,
                    type: notificationType,
                    title: notificationTitle,
                    message: notificationMessage,
                    viewName,
                    recipientIds: recipients,
                    session
                });
            }
        });
        return {
            success: true,
            answer
        };
    } finally {
        await session.endSession();
    }
}

/* ================= SAVE TASK MEDIA ================= */

async function saveTaskMedia(args) {
    const { User, context, projectId, body, file } = args;
    const viewName = body.viewName;
    if (!VIEWS.includes(viewName)) {
        fail("Invalid task view");
    }
    if (!file?.key) {
        fail("Select an image or video");
    }
    const filename = path.basename(file.key);
    const fileType = file.mimetype.startsWith("video/")
        ? "video"
        : "image";
    const session = await mongoose.startSession();
    let oldMediaUrl = "";
    let projectName = "";
    try {
        await session.withTransaction(async () => {
            const { company, project } = await getWritableDashboardProject({
                ...args,
                session
            });
            projectName = project.projectName;
            const existing = project.taskMedia?.[viewName];
            oldMediaUrl = existing?.url || "";
            if (oldMediaUrl && body.overwrite !== "true") {
                fail("Confirm overwrite before replacing media", 409);
            }
            const updatedMedia = {
                url: filename,
                fileType,
                likedBy: [],
                comments: existing?.comments || []
            };
            project.taskMedia[viewName] = updatedMedia;
            company.markModified("projectData");
            await company.save({ session });
            await User.updateMany(
                {
                    _id: {
                        $ne: company._id
                    },
                    "projectData.projectId": project.projectId || project._id
                },
                {
                    $set: {
                        [`projectData.$[p].taskMedia.${viewName}`]: updatedMedia
                    }
                },
                {
                    session,
                    arrayFilters: [{
                        "p.projectId": project.projectId || project._id
                    }]
                }
            );
            const members = await User.find({
                projectData: {
                    $elemMatch: {
                        projectId: project.projectId || project._id,
                        inProject: true
                    }
                }
            })
            .select("_id")
            .session(session)
            .lean();
            await notifyProjectDashboard({
                User,
                context,
                project,
                type: "task_media_upload",
                title: "Task Media Updated",
                message: `${context.userName} updated task media in ${projectName}.`,
                viewName,
                recipientIds: members.map(member => member._id),
                session
            });
        });
    } finally {
        await session.endSession();
    }
    if (oldMediaUrl && oldMediaUrl !== filename) {
        try {
            await deleteProjectMedia(oldMediaUrl);
        } catch (error) {
            console.error("Old task media cleanup failed:", error.message);
        }
    }
    return {
        success: true,
        viewName,
        url: filename,
        fileType,
        answer: `${projectName} task media saved successfully.`
    };
}
module.exports = {
    updateTaskInteraction,
    saveTaskMedia
};