const express = require("express");
const mongoose = require("mongoose");
const Group = require("../models/Group");
const GroupMessage = require("../models/GroupMessage");
const ProjectGroupMessage = require("../models/ProjectGroupMessage");
const { getAgentContext } = require("./agentPermissions");

/* ================= ID VALIDATION ================= */

const validId = value => /^[a-f0-9]{24}$/i.test(String(value || ""));
const objectId = value => new mongoose.Types.ObjectId(String(value));

/* ================= GROUP UNREAD MESSAGE COUNT ================= */

async function unreadByGroup( Model, field, ids, userId ) {
    if (!ids.length) return [];
    return Model.aggregate([
        {
            $match: {
                [field]: {
                    $in: ids.map(objectId)
                },
                senderId: {
                    $ne: objectId(userId)
                },
                seenBy: {
                    $ne: objectId(userId)
                },
                deleted: {
                    $ne: true
                }
            }
        },
        {
            $sort: {
                createdAt: -1,
                _id: -1
            }
        },
        {
            $group: {
                _id: "$" + field,
                unreadCount: {
                    $sum: 1
                },
                latestMessageId: {
                    $first: "$_id"
                },
                createdAt: {
                    $first: "$createdAt"
                }
            }
        }
    ]);
}

/* ================= ALERT ROUTES ================= */

module.exports = function createChatAlertRoutes({ User, Message, verifyToken }) {
    const router = express.Router();
    router.use(verifyToken);
    router.use((req, res, next) => {
        res.setHeader("Cache-Control", "no-store");
        next();
    });

    /* ================= AI GROUP CHAT ALERTS ================= */

    router.get("/groups", async (req, res) => {
        try {
            const ctx = await getAgentContext(
                User,
                req.authUserId
            );
            const member = await User.findById(
                ctx.userId
            )
                .select(
                    "role usedBy isActiveForVendor " +
                    "projectData.projectId " +
                    "projectData.projectName " +
                    "projectData.inProject"
                )
                .lean();
            if (!member) {
                return res.status(401).json({
                    success: false,
                    message: "User not found."
                });
            }

            /* ================= COMPANY GROUP MEMBERSHIP ================= */

            let companyIds = [];
            if (
                ctx.role === "company" ||
                (
                    ctx.role === "customer" &&
                    member.isActiveForVendor === true &&
                    String(member.usedBy) === ctx.companyId
                )
            ) {
                const groups = await Group.find({
                    vendorId: ctx.companyId
                })
                    .select("_id")
                    .lean();
                companyIds = [
                    ...new Set([
                        ctx.companyId,
                        ...groups.map(g => String(g._id))
                    ])
                ].filter(validId);
            }

            /* ================= ACTIVE PROJECT MEMBERSHIP ================= */

            const projects = new Map();
            for (const p of member.projectData || []) {
                if (p.inProject === true && validId(p.projectId)) {
                    projects.set(
                        String(p.projectId),
                        p.projectName || "Project Group"
                    );
                }
            }

            /* ================= FIND INCOMING UNREAD MESSAGES ================= */

            const [
                companyRows,
                projectRows
            ] = await Promise.all([
                unreadByGroup(
                    GroupMessage,
                    "groupId",
                    companyIds,
                    ctx.userId
                ),
                unreadByGroup(
                    ProjectGroupMessage,
                    "projectId",
                    [...projects.keys()],
                    ctx.userId
                )
            ]);
            const notices = [];

            /* ================= COMPANY GROUP ALERT ================= */

            if (companyRows.length) {
                companyRows.sort((a, b) =>
                    new Date(b.createdAt) -
                    new Date(a.createdAt) ||
                    String(b.latestMessageId).localeCompare(
                        String(a.latestMessageId)
                    )
                );
                const latest = companyRows[0];
                const count = companyRows.reduce(
                    (sum, row) => sum + row.unreadCount,
                    0
                );
                notices.push({
                    _id: "group:" + ctx.companyId,
                    type: "company_group_unread",
                    title: "Company Group Chat",
                    message:
                        ctx.companyName +
                        " — " +
                        count +
                        " unread message(s).",
                    unreadCount: count,
                    latestMessageId: String(latest.latestMessageId),
                    createdAt: latest.createdAt
                });
            }

            /* ================= PROJECT GROUP ALERTS ================= */

            for (const row of projectRows) {
                const projectId = String(row._id);
                notices.push({
                    _id: "project-group:" + projectId,
                    type: "project_group_unread",
                    title: "Project Group Chat",
                    message:
                        projects.get(projectId) +
                        " — " +
                        row.unreadCount +
                        " unread message(s).",
                    unreadCount: row.unreadCount,
                    latestMessageId: String(row.latestMessageId),
                    projectId,
                    createdAt: row.createdAt
                });
            }

            /* ================= LATEST ALERT FIRST ================= */

            notices.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
            return res.json({
                success: true,
                notices,
                unreadCount: notices.reduce(
                    (sum, n) => sum + n.unreadCount,
                    0
                )
            });
        } catch (error) {
            console.error("Group alerts:", error.name);
            return res.status(error.status || 500).json({
                success: false,
                message: error.status
                    ? error.message
                    : "Unable to check group messages."
            });
        }
    });

    /* ================= PERSONAL INBOX RED DOT ================= */

    router.get("/personal", async (req, res) => {
        try {
            const userId = String(req.authUserId || "");
            if (!validId(userId) || !await User.exists({ _id: userId })) {
                return res.status(401).json({
                    success: false,
                    message: "Authentication required."
                });
            }
            const unread = await Message.exists({
                receiverId: userId,
                senderId: {
                    $nin: [userId, "", null]
                },
                readAt: {
                    $type: 10
                }
            });
            return res.json({
                success: true,
                hasUnread: Boolean(unread)
            });
        } catch (error) {
            console.error("Personal alerts:", error.name);
            return res.status(500).json({
                success: false,
                message: "Unable to check inbox."
            });
        }
    });
    return router;
};