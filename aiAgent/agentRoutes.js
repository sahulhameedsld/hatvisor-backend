const express = require("express");
const mongoose = require("mongoose");
const Notification = require("../models/Notification");
const AIConversation = require("./conversationModel");
const { 
    getProjectActivity 
} = require("./projectActivityService");
const { 
    getAgentContext
} = require("./agentPermissions");
const {
    understandCommand
} = require("./geminiService");
const {
    executeAgentAction
} = require("./agentActions");
const {
    confirmRecruitment,
    cancelRecruitment,
    getRecruitmentStatus,
    getRecruitmentHistory
} = require("./recruitmentService");
const {
    getLabourRecruitments,
    submitLabourReply
} = require("./recruitmentReplyService");
const {
    getAssignmentOptions,
    assignAvailableWorker
} = require("./assignmentService");
const {
    searchNearbyCompanies,
    getCompanyDetails,
    getCompanyEmployees
} = require("./companyService");
const {
    createCompanyEnquiry,
    confirmCompanyEnquiry,
    sendNextCompanyMessage,
    getCompanyEnquiryStatus,
    getCompanyEnquiryHistory,
    cancelCompanyEnquiry
} = require("./companyEnquiryService");
const {
    getSupportProjects,
    addCompanySupportSource
} = require("./companySupportService");
const {
    syncCompanyReplyNotifications
} = require("./companyReplyNotificationService");
const createProjectRoutes =
    require("./projectRoutes");
const createProjectDashboardRoutes =
    require("./projectDashboardRoutes");
const createProfileRoutes =
    require("./profileRoutes");
const createHomeRoutes =
    require("./homeRoutes");
const createCompanyLabourRoutes =
    require("./companyLabourRoutes");
const createCompanyEmployeeRoutes =
    require("./companyEmployeeRoutes");
const createCompanyEnterpriseRoutes =
    require("./companyEnterpriseRoutes");
const createCompanyInventoryRoutes =
    require("./companyInventoryRoutes");

module.exports = function createAgentRoutes({
    User,
    Message,
    verifyToken,
    findRelevantGuideSections,
    s3,
    getS3ImageKey
}) {
    const router = express.Router();
    const activeRequests = new Set();
    const requestLimits = new Map();
    const WINDOW_MS = 60000;
    const MAX_REQUESTS = 10;
    const cleanupTimer = setInterval(() => {
        const now = Date.now();
        for (const [key, value] of requestLimits) {
            if (now >= value.resetAt) {
                requestLimits.delete(key);
            }
        }
    }, WINDOW_MS);
    cleanupTimer.unref();
    async function verifyAgentAccess(req, res, next) {
        try {
            req.agentContext = await getAgentContext(
                User,
                req.authUserId
            );
            next();
        } catch (error) {
            return res.status(error.status || 500).json({
                success: false,
                message: error.status
                    ? error.message
                    : "Unable to verify AI Agent access"
            });
        }
    }
    // AI AGENT ACCESS CHECK
    router.get(
        "/status",
        verifyToken,
        verifyAgentAccess,
        (req, res) => {
            res.setHeader("Cache-Control", "no-store");
            return res.json({
                success: true,
                available: Boolean(process.env.GEMINI_API_KEY),
                userName: req.agentContext.userName,
                companyName: req.agentContext.companyName
            });
        }
    );
    // AI AGENT CHAT
    router.post(
        "/chat",
        verifyToken,
        verifyAgentAccess,
        async (req, res) => {
            const context = req.agentContext;
            const userId = context.userId;
            res.setHeader("Cache-Control", "no-store");
            const question =
                typeof req.body?.question === "string"
                    ? req.body.question.trim()
                    : typeof req.body?.message === "string"
                        ? req.body.message.trim()
                        : "";
            if (!question || question.length > 3000) {
                return res.status(400).json({
                    success: false,
                    message: "Enter a valid message"
                });
            }
            if (activeRequests.has(userId)) {
                return res.status(429).json({
                    success: false,
                    message: "Please wait for the current AI response"
                });
            }
            const now = Date.now();
            let limit = requestLimits.get(userId);
            if (!limit || now >= limit.resetAt) {
                limit = {
                    count: 0,
                    resetAt: now + WINDOW_MS
                };
                requestLimits.set(userId, limit);
            }
            if (limit.count >= MAX_REQUESTS) {
                return res.status(429).json({
                    success: false,
                    message: "Too many requests. Please try again shortly."
                });
            }
            limit.count += 1;
            const history = Array.isArray(req.body?.history)
                ? req.body.history
                    .slice(-10)
                    .filter(item =>
                        item &&
                        ["user", "assistant"].includes(item.role) &&
                        typeof item.content === "string"
                    )
                    .map(item => ({
                        role: item.role,
                        content: item.content.slice(0, 2000)
                    }))
                : [];
            activeRequests.add(userId);
            try {
                /* ================= UNDERSTAND USER COMMAND ================= */
                const directProfilePicture =
                    /\b(?:profile\s*(?:pic(?:ture)?|photo|dp)|dp)\b/i
                        .test(question) &&
                    /\b(?:change|update|upload|replace|edit|set|how|maathu|maathunga|maathanum|maathura)\b/i
                        .test(question) &&
                    !/\b(?:message|msg|reply|draft|send|employee|labour|customer|company|project)\b/i
                        .test(question);
                const directLabourRate =
                    /\b(?:labou?r\s*rat(?:e|ing)|rate\s+(?:a\s+)?labou?r)\b/i
                        .test(question);
                const directModuleSetting =
                    /\b(?:employees?|production)\b/i.test(question) &&
                    /\b(?:enable|disable|hide|unhide|show|turn\s+(?:on|off)|switch\s+(?:on|off)|on|off)\b/i.test(question) &&
                    /\b(?:settings?|modules?|tab|hide|unhide|enable|disable|turn\s+(?:on|off))\b/i.test(question);
                const intent = directModuleSetting
                    ? {
                        action: "MANUAL_HELP",
                        params: {
                            topic: "dashboard_modules"
                        }
                    }
                    : directLabourRate
                    ? {
                        action: "MANUAL_HELP",
                        params: {
                            topic: "labour_rate"
                        }
                    }
                    : directProfilePicture
                    ? {
                        action: "MANUAL_HELP",
                        params: {
                            topic: "profile_picture"
                        }
                    }
                    : await understandCommand(
                        question,
                        history
                    );
                /* ================= RESTRICTED FEATURE MANUAL HELP ================= */
                if (intent.action === "MANUAL_HELP") {
                    if (intent.params?.topic === "dashboard_modules") {
                        const answer =
                            "Employees and Production visibility can only be changed manually. " +
                            "Open Profile > Settings > Company Dashboard Settings > Modules Control. " +
                            "Tick or untick the required module and tap Save Dashboard Settings. " +
                            "Only the company owner can change it.";
                        return res.json({
                            success: true,
                            action: "CHAT",
                            status: "manual_help",
                            answer,
                            reply: answer,
                            data: null
                        });
                    }
                    const terms = {
                        profile_picture: "profile picture DP camera upload",
                        profile_location: "profile location map picker",
                        switch_account: "switch account",
                        account_role: "switch personal company labour role",
                        delete_account: "delete account settings",
                        labour_rate: "Company Dashboard Enterprise Labour Rate star rating"
                    };
                    const topic = intent.params?.topic;
                    const extra = Object.hasOwn(terms, topic)
                        ? terms[topic]
                        : "";
                    let sections = [];
                    let guideTimer;
                    /* ================= READ EXISTING USER GUIDE ================= */
                    try {
                        const found = await Promise.race([
                            Promise.resolve().then(() =>
                                findRelevantGuideSections(
                                    question + " " + extra,
                                    extra ? [] : history
                                )
                            ),
                            new Promise(resolve => {
                                guideTimer = setTimeout(
                                    () => resolve([]),
                                    5000
                                );
                            })
                        ]);
                        sections = Array.isArray(found)
                            ? found
                                .filter(
                                    section =>
                                        typeof section === "string" &&
                                        section.trim()
                                )
                                .slice(0, 5)
                            : [];
                    } catch (error) {
                        console.error("AI Manual Guide retrieval:", error.name);
                    } finally {
                        clearTimeout(guideTimer);
                    }
                    /* ================= SAFE DEFAULT RESPONSE ================= */
                    let answer =
                        "This change must be performed manually in Hatvisor. " +
                        "Please open Help & Support for the instructions. " +
                        "The relevant user guide section is not available right now.";
                    if (topic === "labour_rate") {
                        answer =
                            "Open Company Dashboard > Enterprise > Labour Rate. " +
                            "Select the labour card and tap the required star rating manually. " +
                            "See Help & Support for details.";
                    }
                    /* ================= GENERATE MANUAL INSTRUCTIONS ================= */
                    if (sections.length > 0) {
                        answer =
                            "This change must be performed manually.\n\n" +
                            "Related Hatvisor User Guide instructions:\n\n" +
                            sections.join("\n\n").slice(0, 3500);
                        try {
                            const manual = await understandCommand(
                                question,
                                [],
                                {
                                    mode: "manualHelp",
                                    guideSections: sections
                                }
                            );
                            if (
                                manual.action === "CHAT" &&
                                manual.reply?.trim()
                            ) {
                                answer = manual.reply;
                            }
                        } catch (error) {
                            console.error("AI Manual Help fallback:", error.name);
                        }
                    }
                    /* ================= RETURN READ-ONLY GUIDANCE ================= */
                    return res.json({
                        success: true,
                        action: "CHAT",
                        status: "manual_help",
                        answer,
                        reply: answer,
                        data: null
                    });
                }
                // VALIDATE AND ROUTE ACTION
                const actionLocation = intent.action === "SEARCH_COMPANY"
                    ? req.body?.companyLocation || req.body?.location
                    : req.body?.location;
                const result = await executeAgentAction(
                    intent,
                    context,
                    User,
                    actionLocation
                );
                return res.json({ ...result, reply: result.answer });
            } catch (error) {
                console.error("Hatvisor AI Agent error:", error.name);
                return res.status(error.status || 500).json({
                    success: false,
                    message: error.status
                        ? error.message
                        : "AI Agent temporarily unavailable"
                });
            } finally {
                activeRequests.delete(userId);
            }
        }
    );

    /* ================= RECRUITMENT CONFIRMATION ================= */

    router.post("/recruitment/:id/confirm", verifyToken, verifyAgentAccess, async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            if (req.body?.confirmed !== true) {
                return res.status(400).json({ success: false, message: "Explicit confirmation required" });
            }
            const result = await confirmRecruitment({
                User,
                Message,
                context: req.agentContext,
                recruitmentId: req.params.id
            });
            return res.json(result);
        } catch (error) {
            console.error("Recruitment confirmation error:", error.name);
            return res.status(error.status || 500).json({
                success: false,
                message: error.status
                    ? error.message
                    : "Unable to confirm recruitment"
            });
        }
    });

    /* ================= RECRUITMENT CANCELLATION ================= */
    
    router.post("/recruitment/:id/cancel", verifyToken, verifyAgentAccess, async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            const result = await cancelRecruitment({
                context: req.agentContext,
                recruitmentId: req.params.id
            });
            return res.json(result);
        } catch (error) {
            return res.status(error.status || 500).json({
                success: false,
                message: error.status
                    ? error.message
                    : "Unable to cancel recruitment"
            });
        }
    });

    /* ================= RECRUITMENT HISTORY ================= */

    router.get("/recruitments/history", verifyToken, verifyAgentAccess, async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            const result = await getRecruitmentHistory({
                context: req.agentContext
            });
            return res.json(result);
        } catch (error) {
            console.error("Recruitment history error:", error.name);
            return res.status(error.status || 500).json({
                success: false,
                message: error.status
                    ? error.message
                    : "Unable to retrieve recruitment history"
            });
        }
    });

    /* ================= RECRUITMENT STATUS ================= */

    router.get("/recruitment/:id", verifyToken, verifyAgentAccess, async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            const result = await getRecruitmentStatus({
                User,
                context: req.agentContext,
                recruitmentId: req.params.id
            });
            return res.json(result);
        } catch (error) {
            return res.status(error.status || 500).json({
                success: false,
                message: error.status
                    ? error.message
                    : "Unable to retrieve recruitment"
            });
        }
    });
    /* ================= LABOUR RECRUITMENT REQUESTS ================= */

    router.get("/labour/recruitments", verifyToken, async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            const result =
                await getLabourRecruitments({
                    User,
                    authUserId: req.authUserId,
                    senderId: req.query.senderId
                });
            return res.json(result);
        } catch (error) {
            console.error("Labour recruitment fetch error:", error.name);
            return res.status(error.status || 500).json({
                success: false,
                message: error.status
                    ? error.message
                    : "Unable to retrieve recruitment requests"
            });
        }
    });

    /* ================= LABOUR RECRUITMENT REPLY ================= */

    router.post("/labour/recruitments/:id/reply", verifyToken, async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            const result = await submitLabourReply({
                User,
                Message,
                authUserId: req.authUserId,
                recruitmentId: req.params.id,
                messageId: req.body?.messageId,
                reply: req.body?.reply
            });
            return res.json(result);
        } catch (error) {
            console.error("Labour recruitment reply error:", error.name);
            return res.status(error.status || 500).json({
                success: false,
                message: error.status
                    ? error.message
                    : "Unable to save recruitment reply"
            });
        }
    });

    /* ================= GET AI NOTIFICATIONS ================= */

    router.get("/notifications", verifyToken, async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            const userId = req.authUserId;
            if (!mongoose.isValidObjectId(userId)) {
                return res.status(401).json({
                    success: false,
                    message: "Authentication required"
                });
            }

            /* ================= SYNC COMPANY REPLIES ================= */

            try {
                const context = await getAgentContext(
                    User,
                    userId
                );
                await syncCompanyReplyNotifications({
                    User,
                    Message,
                    context
                });
            } catch (syncError) {
                if (syncError.status !== 403) {
                    console.error("AI company reply sync error:", syncError.name);
                }
            }

            /* ================= ALL RECIPIENT NOTIFICATIONS ================= */

            const items = await Notification.find({
                "recipients.userId": userId
            })
                .sort({ createdAt: -1 })
                .limit(30)
                .lean();
            const notifications = items.map(item => {
                const recipient = item.recipients.find(
                    r => String(r.userId) === String(userId)
                );
                return {
                    _id: String(item._id),
                    senderId: item.senderId,
                    senderName: item.senderName,
                    senderPic: item.senderPic,
                    type: item.type,
                    title: item.title,
                    message: item.message,
                    recruitmentId: item.recruitmentId,
                    enquiryId: item.enquiryId,
                    replyMessageId: item.replyMessageId,
                    projectId: item.projectId || "",
                    viewName: item.viewName || "",
                    createdAt: item.createdAt,
                    isRead: recipient?.isRead === true
                };
            });
            return res.json({
                success: true,
                notifications
            });
        } catch (error) {
            console.error("AI notification fetch error:", error.name);
            return res.status(500).json({
                success: false,
                message: "Unable to retrieve notifications"
            });
        }
    });

    /* ================= MARK AI NOTIFICATION READ ================= */

    router.post("/notifications/:id/read", verifyToken, async (req, res) => {
        try {
            if (!mongoose.isValidObjectId(req.authUserId)) {
                return res.status(401).json({
                    success: false,
                    message: "Authentication required"
                });
            }
            if (!mongoose.isValidObjectId(req.params.id)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid notification"
                });
            }
            const result = await Notification.updateOne(
                {
                    _id: req.params.id,
                    "recipients.userId": req.authUserId
                },
                {
                    $set: {
                        "recipients.$.isRead": true
                    }
                }
            );
            if (!result.matchedCount) {
                return res.status(404).json({
                    success: false,
                    message: "Notification not found"
                });
            }
            return res.json({
                success: true
            });
        } catch (error) {
            return res.status(500).json({
                success: false,
                message: "Unable to update notification"
            });
        }
    });

    /* ================= AI ASSIGNMENT OPTIONS ================= */

    router.get("/assignment/options", verifyToken, verifyAgentAccess, async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            const result = await getAssignmentOptions({
                User,
                context: req.agentContext,
                recruitmentId: req.query.recruitmentId,
                labourId: req.query.labourId
            });
            return res.json(result);
        } catch (error) {
            console.error("AI assignment options error:", error.name);
            return res.status(error.status || 500).json({
                success: false,
                message: error.status
                    ? error.message
                    : "Unable to retrieve assignment options"
            });
        }
    });

    /* ================= AI ASSIGNMENT CONFIRM ================= */

    router.post("/assignment/confirm", verifyToken, verifyAgentAccess, async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            const result = await assignAvailableWorker({
                User,
                context: req.agentContext,
                body: req.body
            });
            return res.json(result);
        } catch (error) {
            console.error("AI assignment error:", error.name);
            return res.status(error.status || 500).json({
                success: false,
                message: error.status
                    ? error.message
                    : "Unable to complete assignment"
            });
        }
    });

    /* ================= AI COMPANY SEARCH ================= */

    router.post("/companies/search", verifyToken, verifyAgentAccess, async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            const result = await searchNearbyCompanies({
                User,
                context: req.agentContext,
                keyword: req.body?.keyword,
                location: req.body?.location
            });
            return res.json(result);
        } catch (error) {
            console.error("AI company search failed:", error.name);
            return res.status(error.status || 500).json({
                success: false,
                message: error.status
                    ? error.message
                    : "Unable to search companies"
            });
        }
    });

    /* ================= AI COMPANY CATALOGUE ================= */

    router.get("/companies/:id/details", verifyToken, verifyAgentAccess, async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            const company = await getCompanyDetails({
                User,
                companyId: req.params.id
            });
            return res.json({ success: true, company });
        } catch (error) {
            return res.status(error.status || 500).json({
                success: false,
                message: error.status
                    ? error.message
                    : "Unable to retrieve company details"
            });
        }
    });

    /* ================= AI COMPANY EMPLOYEES ================= */

    router.get("/companies/:id/employees", verifyToken, verifyAgentAccess, async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            const employees = await getCompanyEmployees({
                User,
                companyId: req.params.id
            });
            return res.json({
                success: true,
                count: employees.length,
                employees
            });
        } catch (error) {
            return res.status(error.status || 500).json({
                success: false,
                message: error.status
                    ? error.message
                    : "Unable to retrieve company employees"
            });
        }
    });

    /* ================= COMPANY ENQUIRY ROUTE HELPER ================= */

    const companyRoute = handler => async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            const result = await handler(req);
            return res.json(result);
        } catch (error) {
            console.error("AI company operation failed:", error.name);
            return res.status(error.status || 500).json({
                success: false,
                message: error.status
                    ? error.message
                    : "Unable to complete company operation"
            });
        }
    };

    /* ================= CREATE DRAFT ================= */

    router.post("/company-enquiries/draft", verifyToken, verifyAgentAccess, companyRoute(req =>
        createCompanyEnquiry({
            User,
            context: req.agentContext,
            body: req.body
        })
    ));

    /* ================= ENQUIRY HISTORY ================= */

    router.get("/company-enquiries/history", verifyToken, verifyAgentAccess, companyRoute(req =>
        getCompanyEnquiryHistory({
            context: req.agentContext
        })
    ));

    /* ================= CONFIRM ================= */

    router.post("/company-enquiries/:id/confirm", verifyToken, verifyAgentAccess, companyRoute(req =>
        confirmCompanyEnquiry({
            context: req.agentContext,
            enquiryId: req.params.id,
            body: req.body
        })
    ));

    /* ================= SEND NEXT ================= */

    router.post("/company-enquiries/:id/send-next", verifyToken, verifyAgentAccess, companyRoute(req =>
        sendNextCompanyMessage({
            User,
            Message,
            context: req.agentContext,
            enquiryId: req.params.id
        })
    ));

    /* ================= STATUS AND REPLIES ================= */

    router.get("/company-enquiries/:id", verifyToken, verifyAgentAccess, companyRoute(req =>
        getCompanyEnquiryStatus({
            User,
            Message,
            context: req.agentContext,
            enquiryId: req.params.id
        })
    ));

    /* ================= CANCEL ================= */

    router.post("/company-enquiries/:id/cancel", verifyToken, verifyAgentAccess, companyRoute(req =>
        cancelCompanyEnquiry({
            context: req.agentContext,
            enquiryId: req.params.id
        })
    ));

    /* ================= GET PROJECTS ================= */

    router.get("/company-support/projects", verifyToken, verifyAgentAccess, companyRoute(req =>
        getSupportProjects({
            User,
            context: req.agentContext
        })
    ));

    /* ================= ADD SUPPORT SOURCE ================= */

    router.post("/company-support/confirm", verifyToken, verifyAgentAccess, companyRoute(req =>
        addCompanySupportSource({
            User,
            context: req.agentContext,
            body: req.body
        })
    ));
    
    /* ================= AI CONVERSATION HISTORY ================= */

    router.put("/conversations/:id", verifyToken, verifyAgentAccess, async (req, res) => {
        try {
            const conversationId = req.params.id;
            if (!/^[a-zA-Z0-9-]{10,80}$/.test(conversationId)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid conversation ID"
                });
            }
            if (!Array.isArray(req.body.messages)) {
                return res.status(400).json({
                    success: false,
                    message: "Invalid messages"
                });
            }
            const messages = req.body.messages
                .filter(item =>
                    item &&
                    ["user", "assistant"].includes(item.role) &&
                    typeof item.content === "string"
                )
                .slice(-200)
                .map(item => ({
                    role: item.role,
                    content: item.content.slice(0, 12000),
                    action: item.action || "",
                    status: item.status || "",
                    data: item.data || null,
                    isError: item.isError === true
                }));
            const firstQuestion = messages.find(
                item => item.role === "user"
            );
            if (!firstQuestion) {
                return res.json({
                    success: true,
                    saved: false
                });
            }
            if (
                Buffer.byteLength(
                    JSON.stringify(messages),
                    "utf8"
                ) > 2 * 1024 * 1024
            ) {
                return res.status(413).json({
                    success: false,
                    message: "Conversation is too large"
                });
            }
            const context = req.agentContext;
            await AIConversation.updateOne(
                {
                    companyId: context.companyId,
                    createdBy: context.userId,
                    conversationId
                },
                {
                    $set: {
                        title: firstQuestion.content.slice(0, 100),
                        messages
                    }
                },
                {
                    upsert: true,
                    runValidators: true
                }
            );
            return res.json({
                success: true,
                saved: true,
                conversationId
            });
        } catch (error) {
            console.error("AI conversation save error:", error.name);
            return res.status(500).json({
                success: false,
                message: "Unable to save conversation"
            });
        }
    });

    /* ================= LIST CONVERSATIONS ================= */

    router.get("/conversations", verifyToken, verifyAgentAccess, async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            const context = req.agentContext;
            const conversations =
                await AIConversation.find({
                    companyId: context.companyId,
                    createdBy: context.userId
                })
                .select("conversationId title createdAt updatedAt")
                .sort({ updatedAt: -1 })
                .limit(100)
                .lean();
            return res.json({
                success: true,
                conversations
            });
        } catch (error) {
            return res.status(500).json({
                success: false,
                message: "Unable to load conversations"
            });
        }
    });

    /* ================= OPEN CONVERSATION ================= */

    router.get("/conversations/:id", verifyToken, verifyAgentAccess, async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            const context = req.agentContext;
            const conversation =
                await AIConversation.findOne({
                    companyId: context.companyId,
                    createdBy: context.userId,
                    conversationId: req.params.id
                }).lean();
            if (!conversation) {
                return res.status(404).json({
                    success: false,
                    message: "Conversation not found"
                });
            }
            return res.json({
                success: true,
                conversation
            });
        } catch (error) {
            return res.status(500).json({
                success: false,
                message: "Unable to open conversation"
            });
        }
    });

    /* ================= DELETE CONVERSATION ================= */

    router.delete("/conversations/:id", verifyToken, verifyAgentAccess, async (req, res) => {
        try {
            const context = req.agentContext;
            const result = await AIConversation.deleteOne({
                companyId: context.companyId,
                createdBy: context.userId,
                conversationId: req.params.id
            });
            return res.json({
                success: true,
                deleted: result.deletedCount === 1
            });
        } catch (error) {
            return res.status(500).json({
                success: false,
                message: "Unable to delete conversation"
            });
        }
    });
    
    /* ================= COMMON RESPONSE MANAGEMENT ================= */

    router.get("/responses", verifyToken, verifyAgentAccess, async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            const context = req.agentContext;
            const [
                labourResult,
                companyResult,
                projectResponses
            ] = await Promise.all([
                getRecruitmentHistory({ context }),
                getCompanyEnquiryHistory({ context }),
                getProjectActivity({ User, context })
            ]);
            const labourResponses = (
                labourResult.recruitments || []
            ).map(item => ({
                id: item.recruitmentId,
                type: "labour",
                title: `${item.jobRole} Recruitment`,
                status: item.status,
                createdAt: item.createdAt,
                sent: item.summary?.sent || 0,
                replied:
                    (item.summary?.available || 0) +
                    (item.summary?.notAvailable || 0)
            }));
            const companyResponses = (
                companyResult.enquiries || []
            ).map(item => ({
                id: item.enquiryId,
                type: "company",
                title: item.requirement,
                status: item.status,
                createdAt: item.createdAt,
                sent: item.sent || 0
            }));
            const responses = [
                ...labourResponses,
                ...companyResponses,
                ...projectResponses
            ].sort((a, b) =>
                new Date(b.createdAt) - new Date(a.createdAt)
            );
            return res.json({
                success: true,
                responses
            });
        } catch (error) {
            console.error("Response management error:", error.name);
            return res.status(500).json({
                success: false,
                message: "Unable to load responses"
            });
        }
    });

    /* ================= AI PROJECT ROUTES ================= */

    router.use("/projects",
        createProjectRoutes({
            User,
            verifyToken,
            verifyAgentAccess
        })
    );
    
    /* ================= AI PROJECT DASHBOARD ================= */

    router.use("/project-dashboard", createProjectDashboardRoutes({
            User,
            verifyToken,
            verifyAgentAccess
        })
    );

    /* ================= AI PROFILE ROUTES ================= */

    router.use("/profile", createProfileRoutes({
        User,
        Message,
        verifyToken,
        verifyAgentAccess,
        s3,
        getS3ImageKey
    }));

    /* ================= AI COMPANY LABOUR ROUTES ================= */

    router.use(
        "/company-labour",
        createCompanyLabourRoutes({
            User,
            Message,
            verifyToken,
            verifyAgentAccess,
            s3
        })
    );

    /* ================= AI COMPANY EMPLOYEE ROUTES ================= */

    router.use("/company-employees", createCompanyEmployeeRoutes({
        User,
        Message,
        verifyToken,
        verifyAgentAccess,
        s3
    }));

    /* ================= AI COMPANY ENTERPRISE ROUTES ================= */

    router.use("/company-enterprise", createCompanyEnterpriseRoutes({
        User,
        verifyToken,
        verifyAgentAccess,
        s3
    }));

    /* ================= AI COMPANY INVENTORY ROUTES ================= */

    router.use(
        "/company-inventory",
        createCompanyInventoryRoutes({
            User,
            verifyToken,
            verifyAgentAccess
        })
    );

    /* ================= AI HOME HEADER ROUTES ================= */

    router.use("/home", createHomeRoutes({
        User,
        Message,
        verifyToken,
        verifyAgentAccess,
        s3
    }));
    
    return router;
};