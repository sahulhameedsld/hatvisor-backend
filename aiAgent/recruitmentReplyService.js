const mongoose = require("mongoose");
const AIRecruitment = require("./recruitmentModel");
const Notification = require("../models/Notification");

/* ================= ERROR HELPER ================= */

function replyError(message, status = 400) {
    const error = new Error(message);
    error.status = status;
    return error;
}

/* ================= VERIFY LABOUR ================= */

async function verifyLabour(User, authUserId) {
    if (!authUserId || !mongoose.isValidObjectId(authUserId)) {
        throw replyError("Authentication required", 401);
    }
    const labour = await User.findById(authUserId)
        .select("_id name role profilePic")
        .lean();
    if (!labour || labour.role !== "labour") {
        throw replyError("Labour access required", 403);
    }
    return labour;
}

/* ================= GET CHAT RECRUITMENTS ================= */

async function getLabourRecruitments({User, authUserId, senderId}) {
    const labour = await verifyLabour(User, authUserId);
    if (typeof senderId !== "string" || !mongoose.isValidObjectId(senderId)) {
        throw replyError("Invalid chat user");
    }
    const labourId = String(labour._id);
    const recruitments = await AIRecruitment.find({
        createdBy: senderId,
        status: {
            $in: [
                "sending",
                "active",
                "completed",
                "expired"
            ]
        },
        labours: {
            $elemMatch: {
                labourId,
                messageStatus: "sent"
            }
        }
    })
        .select("_id companyName jobRole status " + "expiresAt labours")
        .sort({ createdAt: -1 })
        .limit(100)
        .lean();
    const now = Date.now();
    const requests = recruitments
        .map(recruitment => {
            const worker = recruitment.labours.find(
                item => String(item.labourId) === labourId && item.messageStatus === "sent"
            );
            if (!worker || !worker.messageId) {
                return null;
            }
            const expired = recruitment.status === "expired" || !recruitment.expiresAt ||
                new Date(
                    recruitment.expiresAt
                ).getTime() <= now;
            return {
                recruitmentId: String(recruitment._id),
                messageId: worker.messageId,
                companyName: recruitment.companyName,
                jobRole: recruitment.jobRole,
                replyStatus: worker.replyStatus,
                repliedAt: worker.repliedAt,
                expiresAt: recruitment.expiresAt,
                expired,
                canReply: recruitment.status === "active" && !expired && worker.replyStatus === "pending"
            };
        })
        .filter(Boolean);
    return { success: true, requests };
}

/* ================= SAVE LABOUR REPLY ================= */

async function submitLabourReply({ User, Message, authUserId, recruitmentId, messageId, reply }) {
    const labour = await verifyLabour(User, authUserId);
    if (
        typeof recruitmentId !== "string" ||
        !mongoose.isValidObjectId(recruitmentId) ||
        typeof messageId !== "string" ||
        !mongoose.isValidObjectId(messageId)
    ) {
        throw replyError("Invalid recruitment message");
    }
    if (!["yes", "no"].includes(reply)) {
        throw replyError("Select Yes or No");
    }
    const labourId = String(labour._id);
    const replyStatus = reply === "yes"
        ? "available"
        : "not_available";
    const replyMessageId = new mongoose.Types.ObjectId();
    const session = await mongoose.startSession();
    let result;
    try {
        await session.withTransaction(async () => {
            const recruitment = await AIRecruitment.findOne({
                _id: recruitmentId,
                labours: {
                    $elemMatch: {
                        labourId,
                        messageId,
                        messageStatus: "sent"
                    }
                }
            }).session(session);
            if (!recruitment) {
                throw replyError("Recruitment request not found", 404);
            }
            const worker = recruitment.labours.find(
                item =>
                    String(item.labourId) === labourId &&
                    item.messageId === messageId &&
                    item.messageStatus === "sent"
            );

            /* ================= PREVENT DUPLICATE REPLY ================= */

            if (worker.replyStatus !== "pending") {
                if (worker.replyStatus !== replyStatus) {
                    throw replyError("You have already responded", 409);
                }
                result = {
                    success: true,
                    message: "Reply already recorded",
                    recruitmentId,
                    messageId,
                    replyStatus: worker.replyStatus,
                    replyMessageId: worker.replyMessageId,
                    alreadyReplied: true
                };
                return;
            }

            /* ================= VALIDATE REQUEST ================= */

            const now = new Date();
            if (recruitment.status !== "active" || !recruitment.expiresAt || recruitment.expiresAt <= now) {
                throw replyError("Recruitment is not open for replies", 409);
            }
            const originalMessage =
                await Message.findOne({
                    _id: messageId,
                    senderId: recruitment.createdBy,
                    receiverId: labourId
                })
                .select("_id")
                .session(session);
            if (!originalMessage) {
                throw replyError("Original recruitment message not found", 404);
            }

            /* ================= REPLY MESSAGE ================= */

            const replyText = reply === "yes"
                ? `Yes, I am available for ${recruitment.jobRole} work.`
                : `No, I am not available for ${recruitment.jobRole} work.`;

            /* ================= UPDATE RECRUITMENT ================= */

            const updated = await AIRecruitment.updateOne(
                {
                    _id: recruitmentId,
                    status: "active",
                    expiresAt: {
                        $gt: now
                    },
                    labours: {
                        $elemMatch: {
                            labourId,
                            messageId,
                            messageStatus: "sent",
                            replyStatus: "pending"
                        }
                    }
                },
                {
                    $set: {
                        "labours.$.replyStatus": replyStatus,
                        "labours.$.replyMessageId": String(replyMessageId),
                        "labours.$.replyText": replyText,
                        "labours.$.repliedAt": now
                    }
                },
                {
                    session
                }
            );
            if (updated.modifiedCount !== 1) {
                throw replyError("Unable to update recruitment reply", 409);
            }

            /* ================= SAVE EXISTING CHAT MESSAGE ================= */

            await Message.create(
                [{
                    _id: replyMessageId,
                    senderId: labourId,
                    receiverId: recruitment.createdBy,
                    text: replyText,
                    productId: null
                }],
                {
                    session
                }
            );

            /* ================= AI RECRUITMENT NOTIFICATION ================= */

            await Notification.create(
                [{
                    recipients: [{
                        userId: recruitment.createdBy,
                        isRead: false
                    }],
                    senderId: labour._id,
                    senderName: labour.name || "Worker",
                    senderPic: labour.profilePic || "",
                    type: replyStatus === "available"
                        ? "ai_labour_available"
                        : "ai_labour_unavailable",
                    title: replyStatus === "available"
                        ? "Labour Available"
                        : "Labour Not Available",
                    message: replyStatus === "available"
                        ? `${labour.name || "Worker"} is available for ${recruitment.jobRole} work.`
                        : `${labour.name || "Worker"} is not available for ${recruitment.jobRole} work.`,
                    recruitmentId: String(recruitment._id),
                    createdAt: now
                }],
                {
                    session
                }
            );

            /* ================= COMPLETE RECRUITMENT ================= */

            await AIRecruitment.updateOne(
                {
                    _id: recruitmentId,
                    status: "active",
                    labours: {
                        $not: {
                            $elemMatch: {
                                messageStatus: "sent",
                                replyStatus: "pending"
                            }
                        }
                    }
                },
                {
                    $set: {
                        status: "completed",
                        completedAt: now
                    }
                },
                {
                    session
                }
            );
            result = {
                success: true,
                message: "Reply recorded successfully",
                recruitmentId,
                messageId,
                replyStatus,
                replyMessageId: String(replyMessageId),
                alreadyReplied: false
            };
        });
        return result;
    } finally {
        await session.endSession();
    }
}

/* ================= EXPORT SERVICES ================= */

module.exports = {
    getLabourRecruitments,
    submitLabourReply
};