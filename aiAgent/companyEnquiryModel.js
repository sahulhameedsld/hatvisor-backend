const mongoose = require("mongoose");

const recipientSchema = new mongoose.Schema({
    companyId: {
        type: String,
        required: true
    },
    companyName: String,
    receiverId: {
        type: String,
        required: true
    },
    receiverName: String,
    productId: {
        type: String,
        default: null
    },
    messageId: String,
    messageStatus: {
        type: String,
        enum: ["pending", "sent", "failed", "skipped"],
        default: "pending"
    },
    sentAt: Date,
    failureReason: String
}, {
    _id: false
});

const companyEnquirySchema = new mongoose.Schema({
    companyId: {
        type: String,
        required: true,
        index: true
    },
    createdBy: {
        type: String,
        required: true,
        index: true
    },
    companyName: String,
    requirement: String,
    messageText: {
        type: String,
        required: true
    },
    status: {
        type: String,
        enum: [
            "awaiting_confirmation",
            "sending",
            "active",
            "failed",
            "cancelled"
        ],
        default: "awaiting_confirmation"
    },
    recipients: [recipientSchema],
    confirmationExpiresAt: Date,
    confirmedAt: Date,
    completedAt: Date
}, {
    timestamps: true
});

companyEnquirySchema.index({
    companyId: 1,
    createdBy: 1,
    createdAt: -1
});

module.exports =
    mongoose.models.AICompanyEnquiry ||
    mongoose.model(
        "AICompanyEnquiry",
        companyEnquirySchema
    );