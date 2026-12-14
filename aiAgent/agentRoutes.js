const express = require("express");
const mongoose = require("mongoose");
const Notification = require("../models/Notification");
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
module.exports = function createAgentRoutes({
    User,
    Message,
    verifyToken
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
                available: Boolean(
                    process.env.GEMINI_API_KEY
                ),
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
                // UNDERSTAND USER COMMAND
                const intent = await understandCommand(
                    question,
                    history
                );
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

    /* ================= AI NOTIFICATION TYPES ================= */

    const aiNotificationTypes = [
        "ai_labour_available",
        "ai_labour_unavailable"
    ];

    /* ================= GET AI NOTIFICATIONS ================= */

    router.get("/notifications", verifyToken, verifyAgentAccess, async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            const userId = req.agentContext.userId;
            const items = await Notification.find({
                "recipients.userId": userId,
                type: { $in: aiNotificationTypes }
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
                    createdAt: item.createdAt,
                    isRead: recipient?.isRead === true
                };
            });
            return res.json({ success: true, notifications });
        } catch (error) {
            console.error("AI notification fetch error:", error.name);
            return res.status(500).json({ success: false, message: "Unable to retrieve notifications" });
        }
    });

    /* ================= MARK AI NOTIFICATION READ ================= */

    router.post("/notifications/:id/read", verifyToken, verifyAgentAccess, async (req, res) => {
        try {
            if (!mongoose.isValidObjectId(req.params.id)) {
                return res.status(400).json({ success: false, message: "Invalid notification" });
            }
            const result = await Notification.updateOne(
                {
                    _id: req.params.id,
                    type: { $in: aiNotificationTypes },
                    "recipients.userId": req.agentContext.userId
                },
                {
                    $set: {
                        "recipients.$.isRead": true
                    }
                }
            );
            if (!result.matchedCount) {
                return res.status(404).json({ success: false, message: "Notification not found" });
            }
            return res.json({ success: true });
        } catch (error) {
            return res.status(500).json({ success: false, message: "Unable to update notification" });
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
    return router;
};
