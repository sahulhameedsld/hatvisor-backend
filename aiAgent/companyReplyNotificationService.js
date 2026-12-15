const mongoose = require("mongoose");
const Notification = require("../models/Notification");
const AICompanyEnquiry = require("./companyEnquiryModel");

/* ================= COMPANY REPLY NOTIFICATION ================= */

async function notifyCompanyReply({User, Message, message}) {
    const senderId = String(message.senderId || "");
    const receiverId = String(message.receiverId || "");
    if (
        !mongoose.isValidObjectId(senderId) ||
        !mongoose.isValidObjectId(receiverId) ||
        senderId === receiverId
    ) return;
    const replyTime = message.createdAt || new Date();
    const enquiries = await AICompanyEnquiry.find({
        createdBy: receiverId,
        status: {
            $in: ["sending", "active"]
        },
        recipients: {
            $elemMatch: {
                receiverId: senderId,
                messageStatus: "sent",
                sentAt: {
                    $lt: replyTime
                }
            }
        }
    })
    .select("_id recipients")
    .lean();
    if (!enquiries.length) return;
    const candidates = enquiries
        .map(enquiry => {
            const recipient = enquiry.recipients.find(
                item =>
                    String(item.receiverId) === senderId &&
                    item.messageStatus === "sent" &&
                    item.sentAt &&
                    new Date(item.sentAt) < new Date(replyTime)
            );
            return {
                enquiry,
                recipient
            };
        })
        .filter(item => item.recipient)
        .sort((a, b) =>
            new Date(b.recipient.sentAt) -
            new Date(a.recipient.sentAt)
        );
    const selected = candidates[0];
    if (!selected) return;
    const previousOutgoing = await Message.findOne({
        senderId: receiverId,
        receiverId: senderId,
        createdAt: {
            $lt: replyTime
        }
    })
    .sort({ createdAt: -1, _id: -1 })
    .select("_id")
    .lean();
    if (
        !previousOutgoing ||
        String(previousOutgoing._id) !==
        String(selected.recipient.messageId)
    ) return;
    const sender = await User.findById(senderId)
        .select(
            "name companyName companyLogo profilePic"
        )
        .lean();
    const senderName =
        sender?.companyName ||
        sender?.name ||
        selected.recipient.receiverName ||
        "Company";
    const replyText = String(
        message.text || "Product response"
    ).slice(0, 500);
    const replyMessageId = String(message._id);
    try {
        await Notification.updateOne(
            {
                type: "ai_company_reply",
                replyMessageId
            },
            {
                $setOnInsert: {
                    recipients: [{
                        userId: receiverId,
                        isRead: false
                    }],
                    senderId,
                    senderName,
                    senderPic: sender?.companyLogo || sender?.profilePic || "",
                    type: "ai_company_reply",
                    title: "Company enquiry reply",
                    message: `${senderName}: ${replyText}`,
                    enquiryId: String(selected.enquiry._id),
                    replyMessageId,
                    createdAt: new Date()
                }
            },
            {
                upsert: true,
                runValidators: true
            }
        );
    } catch (error) {
        if (error.code !== 11000) {
            throw error;
        }
    }
}

/* ================= SYNC COMPANY REPLY NOTIFICATIONS ================= */

async function syncCompanyReplyNotifications({User, Message, context}) {
    const userId = String(context.userId);
    const companyId = String(context.companyId);
    const enquiries = await AICompanyEnquiry.find({
        createdBy: userId,
        companyId,
        status: {
            $in: ["sending", "active"]
        },
        recipients: {
            $elemMatch: {
                messageStatus: "sent"
            }
        }
    })
    .sort({ createdAt: -1 })
    .limit(50)
    .select("_id recipients")
    .lean();
    const processedMessages = new Set();
    for (const enquiry of enquiries) {
        for (const recipient of enquiry.recipients) {
            if (
                recipient.messageStatus !== "sent" ||
                !recipient.sentAt ||
                !recipient.receiverId
            ) continue;
            const replies = await Message.find({
                senderId: String(recipient.receiverId),
                receiverId: userId,
                createdAt: {
                    $gt: recipient.sentAt
                }
            })
            .sort({ createdAt: -1 })
            .limit(30)
            .lean();
            if (!replies.length) continue;
            const replyIds = replies.map(
                reply => String(reply._id)
            );
            const existingNotifications =
                await Notification.find({
                    type: "ai_company_reply",
                    "recipients.userId": userId,
                    replyMessageId: {
                        $in: replyIds
                    }
                })
                .select("replyMessageId")
                .lean();
            const notifiedIds = new Set(
                existingNotifications.map(
                    item => String(item.replyMessageId)
                )
            );
            for (const reply of replies) {
                const replyId = String(reply._id);
                if (notifiedIds.has(replyId) || processedMessages.has(replyId)) continue;
                await notifyCompanyReply({
                    User,
                    Message,
                    message: reply
                });
                processedMessages.add(replyId);
            }
        }
    }
}

module.exports = {
    notifyCompanyReply,
    syncCompanyReplyNotifications
};