const mongoose = require("mongoose");
const GroupMessageSchema = new mongoose.Schema({
    groupId:{
        type:mongoose.Schema.Types.ObjectId,
        ref:"Group",
        required:true
    },
    senderId:{
        type:mongoose.Schema.Types.ObjectId,
        ref:"User",
        required:true
    },
    message:{
        type:String,
        default:""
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
        ref: "GroupMessage",
        default:null
    },
    isEdited:{
        type:Boolean,
        default:false
    },
    deleted:{
        type:Boolean,
        default:false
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
    seenBy:[{
        type:mongoose.Schema.Types.ObjectId,
        ref:"User"
    }]
},{timestamps:true});
GroupMessageSchema.index({
    groupId: 1,
    createdAt: -1
});
module.exports = mongoose.model("GroupMessage",GroupMessageSchema);