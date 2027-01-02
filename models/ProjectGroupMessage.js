const mongoose = require("mongoose");

const ProjectGroupMessageSchema = new mongoose.Schema({
    projectId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Project",
        required: true
    },
    senderId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true
    },
    message: {
        type: String,
        default: ""
    },
    attachments: {
        filename: { type: String, default: "" },
        attachmentSetPath: {
            type: String,
            default: "uploads/temp"
        },
        originalname: {
            type: String,
            default: ""
        },
        mimetype: {
            type: String,
            default: ""
        },
        isVoiceNote: {
            type: Boolean,
            default: false
        }
    },
    syncStatus: [{
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        status: { type: Boolean, default: false }
    }],
    replyTo: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "ProjectGroupMessage",
        default: null
    },
    isEdited: {
        type: Boolean,
        default: false
    },
    deleted: {
        type: Boolean,
        default: false
    },
    isForwarded: {
        type: Boolean,
        default: false
    },
    forwardedBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null
    },
    originalSenderId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null
    },
    originalMessageId: {
        type: mongoose.Schema.Types.ObjectId,
        default: null
    },
    reactions: [{
        userId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true
        },
        emoji: {
            type: String,
            required: true,
            enum: ["👍", "❤️", "😂", "😮", "😢", "🙏"]
        }
    }],
    seenBy: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: "User"
    }]
}, { timestamps: true });
ProjectGroupMessageSchema.index({
    projectId: 1,
    createdAt: -1
});
module.exports = mongoose.model("ProjectGroupMessage", ProjectGroupMessageSchema);