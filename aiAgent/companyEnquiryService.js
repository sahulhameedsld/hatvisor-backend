const mongoose = require("mongoose");
const AICompanyEnquiry = require("./companyEnquiryModel");
const { understandCommand } = require("./geminiService");
const MAX_RECIPIENTS = 50;

function enquiryError(message, status = 400) {
    const error = new Error(message);
    error.status = status;
    return error;
}

function enquiryFilter(context, enquiryId) {
    if (!mongoose.isValidObjectId(enquiryId)) {
        throw enquiryError("Invalid enquiry ID");
    }
    return {
        _id: enquiryId,
        companyId: context.companyId,
        createdBy: context.userId
    };
}

/* ================= VALIDATE RECIPIENT ================= */

async function validateRecipient({ User, context, target }) {
    if (!target || !mongoose.isValidObjectId(target.companyId)) {
        throw enquiryError("Invalid company");
    }
    const company = await User.findOne({
        _id: target.companyId,
        role: "company"
    })
        .select("_id companyName products")
        .lean();
    if (!company) {
        throw enquiryError("Company not found", 404);
    }
    if (String(company._id) === context.companyId) {
        throw enquiryError("Cannot send an enquiry to your own company");
    }
    let receiverId = String(company._id);
    let receiverName = company.companyName;
    let productId = null;

    /* EMPLOYEE ENQUIRY */

    if (target.employeeId) {
        if (!mongoose.isValidObjectId(target.employeeId)) {
            throw enquiryError("Invalid employee");
        }
        const employee = await User.findOne({
            _id: target.employeeId,
            role: "customer",
            createdBy: String(company._id),
            subRole: {
                $nin: [null, ""],
                $exists: true
            },
            isActiveForVendor: {
                $ne: false
            }
        })
            .select("_id name")
            .lean();
        if (!employee) {
            throw enquiryError("Employee is no longer available", 404);
        }
        receiverId = String(employee._id);
        receiverName = employee.name;
    }

    /* PRODUCT ATTACHMENT */

    if (target.productId) {
        if (target.employeeId) {
            throw enquiryError("Product enquiries must be sent to the company");
        }
        const product = (company.products || []).find(
            item => String(item._id) === String(target.productId)
        );
        if (!product) {
            throw enquiryError("Product is no longer available", 404);
        }
        productId = String(product._id);
    }
    return {
        companyId: String(company._id),
        companyName: company.companyName,
        receiverId,
        receiverName,
        productId,
        messageStatus: "pending"
    };
}

/* ================= PREPARE PROFESSIONAL MESSAGE ================= */

async function prepareCompanyMessage(requirement, context) {
    const fallback =
        `Hello,\n\n` +
        `We are contacting you on behalf of ` +
        `${context.companyName}.\n\n` +
        `${requirement}\n\n` +
        `Kindly share the relevant details.\n\n` +
        `Thank you.`;
    try {
        const result = await understandCommand(
            JSON.stringify({
                task: "DRAFT_COMPANY_ENQUIRY",
                companyName: context.companyName,
                requirement
            }),
            []
        );
        const message = result.params?.messageText;
        if (
            result.action === "CHAT" &&
            typeof message === "string" &&
            message.trim() &&
            message.length <= 4000
        ) {
            return message.trim();
        }
    } catch (error) {
        console.error("Company enquiry drafting fallback:", error.name);
    }
    return fallback;
}

/* ================= CREATE ENQUIRY DRAFT ================= */

async function createCompanyEnquiry({User, context, body}) {
    const requirement = typeof body?.requirement === "string"
        ? body.requirement.trim()
        : "";
    if (!requirement || requirement.length > 2000) {
        throw enquiryError("Enter a valid requirement");
    }
    const targets = body?.targets;
    if (!Array.isArray(targets) || !targets.length || targets.length > MAX_RECIPIENTS) {
        throw enquiryError("Select between 1 and 50 recipients");
    }
    const uniqueRecipients = new Map();
    for (const target of targets) {
        const recipient = await validateRecipient({
            User,
            context,
            target
        });
        uniqueRecipients.set(
            recipient.receiverId,
            recipient
        );
    }
    const messageText = await prepareCompanyMessage(
        requirement,
        context
    );
    const enquiry = await AICompanyEnquiry.create({
        companyId: context.companyId,
        companyName: context.companyName,
        createdBy: context.userId,
        requirement,
        messageText,
        status: "awaiting_confirmation",
        recipients: [...uniqueRecipients.values()],
        confirmationExpiresAt: new Date(
            Date.now() + 10 * 60 * 1000
        )
    });
    return {
        success: true,
        enquiryId: String(enquiry._id),
        messageText,
        status: enquiry.status,
        recipients: enquiry.recipients
    };
}

/* ================= APPROVE ENQUIRY ================= */

async function confirmCompanyEnquiry({context, enquiryId, body}) {
    if (body?.confirmed !== true) {
        throw enquiryError("Explicit confirmation is required");
    }
    const messageText = typeof body.messageText === "string"
        ? body.messageText.trim()
        : "";
    if (!messageText || messageText.length > 4000) {
        throw enquiryError("Invalid message");
    }
    const filter = enquiryFilter(context, enquiryId);
    const enquiry = await AICompanyEnquiry.findOneAndUpdate(
        {
            ...filter,
            status: "awaiting_confirmation",
            confirmationExpiresAt: { $gt: new Date() }
        },
        {
            $set: {
                status: "sending",
                messageText,
                confirmedAt: new Date()
            }
        },
        {
            new: true
        }
    );
    if (!enquiry) {
        throw enquiryError("Enquiry expired or already confirmed", 409);
    }
    return {
        success: true,
        enquiryId,
        status: "sending"
    };
}

/* ================= SEND NEXT MESSAGE ================= */

async function sendNextCompanyMessage({User, Message, context, enquiryId}) {
    const filter = enquiryFilter(
        context,
        enquiryId
    );
    const session = await mongoose.startSession();
    try {
        await session.withTransaction(async () => {
            const enquiry = await AICompanyEnquiry.findOne({
                ...filter,
                status: "sending"
            }).session(session);
            if (!enquiry) return;
            const recipient = enquiry.recipients.find(
                item => item.messageStatus === "pending"
            );
            if (!recipient) {
                enquiry.status = enquiry.recipients.some(
                    item => item.messageStatus === "sent"
                )
                ? "active"
                : "failed";
                enquiry.completedAt = new Date();
                await enquiry.save({ session });
                return;
            }
            const target = {
                companyId: recipient.companyId,
                productId: recipient.productId
            };
            if (recipient.receiverId !== recipient.companyId) {
                target.employeeId = recipient.receiverId;
            }
            try {
                await validateRecipient({ User, context, target });
            } catch (error) {
                if (![400, 404].includes(error.status)) {
                    throw error;
                }
                recipient.messageStatus = "skipped";
                recipient.failureReason = error.message;
                await enquiry.save({ session });
                return;
            }

            /* PREVENT REPEATED BULK ENQUIRIES */

            const recent = await AICompanyEnquiry.findOne({
                _id: {
                    $ne: enquiry._id
                },
                companyId: context.companyId,
                messageText: enquiry.messageText,
                recipients: {
                    $elemMatch: {
                        receiverId: recipient.receiverId,
                            messageStatus: "sent",
                            sentAt: {
                                $gte: new Date(
                                    Date.now() -
                                    24 * 60 * 60 * 1000
                                )
                            }
                        }
                    }
                })
                    .select("_id")
                    .session(session);
            if (recent) {
                recipient.messageStatus = "skipped";
                recipient.failureReason = "Same enquiry recently sent";
                await enquiry.save({ session });
                return;
            }
            const messageId = new mongoose.Types.ObjectId();
            await Message.create(
                [{
                    _id: messageId,
                    senderId: context.userId,
                    receiverId: recipient.receiverId,
                    text: enquiry.messageText,
                    productId:
                        recipient.productId || null
                }],
                {
                    session
                }
            );
            recipient.messageId = String(messageId);
            recipient.messageStatus = "sent";
            recipient.sentAt = new Date();
            await enquiry.save({ session });
        });
    } finally {
        await session.endSession();
    }
    return await getCompanyEnquiryStatus({
        User,
        Message,
        context,
        enquiryId
    });
}

/* ================= GET ENQUIRY STATUS ================= */

async function getCompanyEnquiryStatus({ User, Message, context, enquiryId }) {
    const enquiry = await AICompanyEnquiry.findOne(
        enquiryFilter(context, enquiryId)
    ).lean();
    if (!enquiry) {
        throw enquiryError("Enquiry not found", 404);
    }
    const recipients = [];
    for (const item of enquiry.recipients) {
        const company = await User.findById(
            item.companyId
        )
            .select("_id companyName companyLogo " + "category companyPhone phone companyLocation")
            .lean();
        let reply = null;
        if (item.messageStatus === "sent" && item.sentAt) {
            reply = await Message.findOne({
                senderId: item.receiverId,
                receiverId: context.userId,
                createdAt: {
                    $gt: item.sentAt
                }
            })
                .sort({ createdAt: -1 })
                .select("_id text createdAt productId")
                .lean();
        }
        recipients.push({
            ...item,
            companyLogo: company?.companyLogo || "",
            category: company?.category || "",
            phone: company?.companyPhone || company?.phone || "",
            city: company?.companyLocation?.city || "",
            reply: reply
                ? {
                    messageId: String(reply._id),
                    text: reply.text,
                    createdAt: reply.createdAt,
                    productId: reply.productId
                }
                : null
        });
    }
    const summary = {
        total: recipients.length,
        sent: recipients.filter(item => item.messageStatus === "sent").length,
        pending: recipients.filter(item => item.messageStatus === "pending").length,
        skipped: recipients.filter(item => item.messageStatus === "skipped").length,
        failed: recipients.filter(item => item.messageStatus === "failed").length,
        replied: recipients.filter(item => item.reply).length
    };
    return {
        success: true,
        enquiryId: String(enquiry._id),
        status: enquiry.status,
        messageText: enquiry.messageText,
        summary,
        recipients
    };
}

/* ================= ENQUIRY HISTORY ================= */

async function getCompanyEnquiryHistory({context}) {
    const enquiries = await AICompanyEnquiry.find({
        companyId: context.companyId,
        createdBy: context.userId
    })
    .sort({ createdAt: -1 })
    .limit(50)
    .select("_id requirement status createdAt recipients")
    .lean();
    return {
        success: true,
        enquiries: enquiries.map(item => ({
            enquiryId: String(item._id),
            requirement: item.requirement,
            status: item.status,
            createdAt: item.createdAt,
            total: item.recipients.length,
            sent: item.recipients.filter(
                recipient => recipient.messageStatus === "sent"
            ).length
        }))
    };
}

/* ================= CANCEL ENQUIRY ================= */

async function cancelCompanyEnquiry({ context, enquiryId }) {
    const result = await AICompanyEnquiry.updateOne(
        {
            ...enquiryFilter(context, enquiryId),
            status: "awaiting_confirmation"
        },
        {
            $set: {
                status: "cancelled"
            }
        }
    );
    if (!result.modifiedCount) {
        throw enquiryError("Enquiry cannot be cancelled", 409);
    }
    return {
        success: true,
        status: "cancelled"
    };
}

module.exports = {
    createCompanyEnquiry,
    confirmCompanyEnquiry,
    sendNextCompanyMessage,
    getCompanyEnquiryStatus,
    getCompanyEnquiryHistory,
    cancelCompanyEnquiry
};