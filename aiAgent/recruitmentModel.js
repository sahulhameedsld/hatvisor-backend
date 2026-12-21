const mongoose = require("mongoose");

/* ================= RECRUITMENT LABOUR SCHEMA ================= */

const recruitmentLabourSchema = new mongoose.Schema({
    labourId: {
        type: String,
        required: true
    },
    name: {
        type: String,
        default: ""
    },
    jobRole: {
        type: String,
        default: ""
    },
    distance: {
        type: Number,
        default: null
    },
    messageId: {
        type: String,
        default: null
    },
    messageStatus: {
        type: String,
        enum: [
            "pending",
            "sending",
            "sent",
            "failed",
            "skipped"
        ],
        default: "pending"
    },
    replyStatus: {
        type: String,
        enum: [
            "pending",
            "available",
            "not_available"
        ],
        default: "pending"
    },
    replyMessageId: {
        type: String,
        default: null
    },
    replyText: {
        type: String,
        default: ""
    },
    sentAt: {
        type: Date,
        default: null
    },
    repliedAt: {
        type: Date,
        default: null
    },
    failureReason: {
        type: String,
        default: ""
    },
    assignedProjectId: {
        type: String,
        default: ""
    },
    assignedAt: {
        type: Date,
        default: null
    }
}, {
    _id: false
});

/* ================= RECRUITMENT REQUEST SCHEMA ================= */

const recruitmentSchema = new mongoose.Schema({
    companyId: {
        type: String,
        required: true,
        index: true
    },
    companyName: {
        type: String,
        required: true
    },
    createdBy: {
        type: String,
        required: true,
        index: true
    },
    createdByName: {
        type: String,
        default: ""
    },
    jobRole: {
        type: String,
        required: true,
        trim: true
    },
    radius: {
        type: Number,
        required: true,
        enum: [5, 10, 25, 50, 100]
    },
    totalMatched: {
        type: Number,
        default: 0
    },
    status: {
        type: String,
        enum: [
            "awaiting_confirmation",
            "sending",
            "active",
            "completed",
            "cancelled",
            "expired",
            "failed"
        ],
        default: "awaiting_confirmation",
        index: true
    },
    labours: {
        type: [recruitmentLabourSchema],
        default: []
    },
    confirmedAt: {
        type: Date,
        default: null
    },
    confirmedBy: {
        type: String,
        default: null
    },
    completedAt: {
        type: Date,
        default: null
    },
    cancelledAt: {
        type: Date,
        default: null
    },
    confirmationExpiresAt: {
        type: Date,
        required: true
    },
    expiresAt: {
        type: Date,
        default: null
    }
}, {
    timestamps: true
});

/* ================= DATABASE INDEXES ================= */

recruitmentSchema.index({
    companyId: 1,
    createdAt: -1
});
recruitmentSchema.index({
    createdBy: 1,
    status: 1,
    createdAt: -1
});
recruitmentSchema.index({
    "labours.labourId": 1,
    status: 1
});
recruitmentSchema.index({
    status: 1,
    expiresAt: 1
});

/* ================= EXPORT MODEL ================= */

module.exports = mongoose.models.AIRecruitment || mongoose.model("AIRecruitment", recruitmentSchema);