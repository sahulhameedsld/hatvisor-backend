const mongoose = require("mongoose");

const conversationSchema = new mongoose.Schema({
    companyId: {
        type: String,
        required: true
    },
    createdBy: {
        type: String,
        required: true
    },
    conversationId: {
        type: String,
        required: true
    },
    title: {
        type: String,
        default: "New conversation"
    },
    messages: [{
        _id: false,
        role: {
            type: String,
            enum: ["user", "assistant"],
            required: true
        },
        content: String,
        action: String,
        status: String,
        data: mongoose.Schema.Types.Mixed,
        isError: Boolean
    }]
}, {
    timestamps: true
});

conversationSchema.index({
    companyId: 1,
    createdBy: 1,
    conversationId: 1
}, {
    unique: true
});

conversationSchema.index({
    companyId: 1,
    createdBy: 1,
    updatedAt: -1
});

module.exports =
    mongoose.models.AIConversation ||
    mongoose.model(
        "AIConversation",
        conversationSchema
    );