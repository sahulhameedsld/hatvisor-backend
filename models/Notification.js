const mongoose = require("mongoose");
const NotificationRecipientSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true
    },
    isRead: {
      type: Boolean,
      default: false
    }
  },
  {
    _id: false
  }
);
const NotificationSchema = new mongoose.Schema({
  recipients: {
    type: [NotificationRecipientSchema],
    default: []
  },
  senderId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User"
  },
  senderName: { type: String, default: "" },
  senderPic: { type: String, default: "" },
  type: { 
    type: String, 
    enum: [
      "project_assigned",
      "labour_assigned", 
      "material_shipped", 
      "material_delivered",
      "material_reorder",
      "feed_like", 
      "task_media_upload", 
      "task_comment", 
      "task_like", 
      "ai_labour_available", 
      "ai_labour_unavailable", 
      "ai_company_reply",
      "ai_project_created"
    ], 
    required: true 
  },
  title: { type: String, required: true },
  message: { type: String, required: true },
  projectId: { type: String, default: "" },
  viewName: { type: String, default: "" },
  recruitmentId: { type: String, default: "" },
  enquiryId: { type: String, default: "" },
  replyMessageId: { type: String },
  createdAt: { type: Date, default: Date.now, index: true }
});
NotificationSchema.index({
  "recipients.userId": 1,
  createdAt: -1
});
NotificationSchema.index(
    {
        replyMessageId: 1
    },
    {
        unique: true,
        partialFilterExpression: {
            type: "ai_company_reply",
            replyMessageId: {
                $type: "string"
            }
        }
    }
);
module.exports = mongoose.model("Notification", NotificationSchema);