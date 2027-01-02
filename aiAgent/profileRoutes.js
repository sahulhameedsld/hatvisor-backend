const express = require("express");
const { DateTime } = require("luxon");
const { GetObjectCommand } = require("@aws-sdk/client-s3");
const { understandCommand } = require("./geminiService");
const fail = (message, status = 400) => {
    throw Object.assign(new Error(message), { status });
};
const idOK = id =>
    typeof id === "string" && /^[a-f0-9]{24}$/i.test(id);
const colorOK = value =>
    typeof value === "string" && /^#[a-f0-9]{6}$/i.test(value);
const clean = (value, max) =>
    typeof value === "string"
        ? value.trim().slice(0, max)
        : "";
module.exports = function createProfileRoutes({
    User,
    Message,
    verifyToken,
    verifyAgentAccess,
    s3,
    getS3ImageKey
}) {
    const router = express.Router();
    router.use(verifyToken, verifyAgentAccess);
    
    /* ================= PERSONAL CHAT RESTRICTION ================= */
    
    router.use((req, res, next) => {
        if (
            ["/inbox", "/draft", "/send"].includes(
                req.path.replace(/\/+$/, "").toLowerCase()
            )
        ) {
            return res.status(403).json({
                success: false,
                message:
                    "Personal inbox is managed manually. " +
                    "Open Profile > Chat."
            });
        }
        next();
    });

    /* ================= ERROR HANDLER ================= */

    const handle = fn => async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            await fn(req, res);
        } catch (error) {
            console.error("AI Profile:", error.name);
            res.status(error.status || 500).json({
                success: false,
                message: error.status
                    ? error.message
                    : "Profile operation failed."
            });
        }
    };

    /* ================= COMPANY OWNER ACCESS ================= */

    const owner = async req => {
        const ctx = req.agentContext;
        if (ctx.role !== "company" || ctx.userId !== ctx.companyId) {
            fail("Only the company owner can change dashboard colours.", 403);
        }
        const company = await User.findOne({
            _id: ctx.userId,
            role: "company"
        })
        .select("companyLogo companyName dashboardSettings projectData")
        .lean();
        if (!company) {
            fail("Company not found.", 404);
        }
        return company;
    };

    /* ================= PROJECT REFERENCE LIST ================= */

    const projects = company =>
        (company.projectData || [])
            .filter(p => p.inProject === true)
            .map(p => ({
                projectId: String(p.projectId || p._id),
                projectName: p.projectName || "",
                cover: p.cover || ""
            }));

    /* ================= GET DASHBOARD SETTINGS ================= */

    router.get("/theme", handle(async (req, res) => {
        const company = await owner(req);
        res.json({
            success: true,
            companyName: company.companyName,
            hasLogo: Boolean(company.companyLogo),
            settings: company.dashboardSettings || {},
            projects: projects(company).map(p => ({
                projectId: p.projectId,
                projectName: p.projectName,
                hasCover: Boolean(p.cover)
            }))
        });
    }));

    /* ================= READ ACTUAL LOGO / COVER IMAGE ================= */

    router.get("/theme-image", handle(async (req, res) => {
        const company = await owner(req);
        const target = req.query.target;
        if (!["company", "project"].includes(target)) {
            fail("Invalid dashboard.");
        }
        const project = target === "project"
            ? projects(company).find(p => p.projectId === req.query.projectId)
            : null;
        if (target === "project" && !project) {
            fail("Project not found.", 404);
        }
        const key = getS3ImageKey(
            target === "company"
                ? company.companyLogo
                : project.cover
        );
        if (!key || !/\.(jpg|jpeg|png|webp|gif)$/i.test(key)
        ) {
            fail("No supported reference image.", 404);
        }
        const result = await s3.send(
            new GetObjectCommand({
                Bucket: process.env.AWS_BUCKET_NAME,
                Key: key
            }),
            {
                abortSignal: AbortSignal.timeout(15000)
            }
        );
        const max = 10 * 1024 * 1024;
        if (!result.ContentLength || result.ContentLength > max) {
            result.Body?.destroy?.();
            fail("Reference image is too large.", 413);
        }
        const bytes = Buffer.from(
            await result.Body.transformToByteArray()
        );
        if (bytes.length > max) {
            fail("Reference image is too large.", 413);
        }
        const extension = key.split(".").pop().toLowerCase();
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.type(extension === "jpg"
            ? "jpeg"
            : extension
        ).send(bytes);
    }));

    /* ================= SAVE CONFIRMED THEME ================= */

    router.put("/theme", handle(async (req, res) => {
        const company = await owner(req);
        const {
            target,
            projectId,
            headerBackground,
            headerFontColor,
            confirmed
        } = req.body || {};
        if (confirmed !== true) {
            fail("Confirmation required.");
        }
        if (!["company", "project"].includes(target) || !colorOK(headerBackground) || !colorOK(headerFontColor)) {
            fail("Select valid dashboard colours.");
        }
        if (target === "project" && !projects(company).some(
            p => p.projectId === projectId
        )) {
            fail("Project not found.", 404);
        }
        const result = await User.updateOne(
            {
                _id: req.agentContext.userId,
                role: "company"
            },
            {
                $set: {
                    [`dashboardSettings.${target}.headerBackground`]:
                        headerBackground.toUpperCase(),
                    [`dashboardSettings.${target}.headerFontColor`]:
                        headerFontColor.toUpperCase()
                }
            }
        );
        if (!result.matchedCount) {
            fail("Company not found.", 404);
        }
        res.json({
            success: true,
            answer: target === "company"
                ? "Company Dashboard colours updated."
                : "Shared Project Dashboard colours updated for all company projects."
        });
    }));

    /* ================= VERIFY RECEIVED MESSAGE ================= */

    const incoming = async (req, messageId) => {
        if (!idOK(messageId)) {
            fail("Invalid message.");
        }
        const item = await Message.findOne({
            _id: messageId,
            receiverId: req.agentContext.userId,
            senderId: {
                $ne: req.agentContext.userId
            }
        })
        .select("_id senderId text createdAt")
        .lean();
        if (
            !item ||
            !idOK(item.senderId) ||
            !await User.exists({
                _id: item.senderId
            })
        ) {
            fail("Received message not found.", 404);
        }
        return item;
    };

    /* ================= GET UNREAD PERSONAL MESSAGES ================= */

    router.get("/inbox", handle(async (req, res) => {
        const query = {
            receiverId: req.agentContext.userId,
            senderId: {
                $ne: req.agentContext.userId
            },
            readAt: {
                $type: 10
            }
        };
        if (req.query.period !== "all") {
            const start = DateTime.now()
                .setZone("Asia/Kolkata")
                .startOf("day");
            query.createdAt = {
                $gte: start.toJSDate(),
                $lt: start.plus({
                    days: 1
                }).toJSDate()
            };
        }
        const rows = await Message.find(query)
            .select("_id senderId text productId createdAt")
            .sort({
                createdAt: -1,
                _id: -1
            })
            .limit(101)
            .lean();
        const ids = [...new Set(
            rows.map(m => m.senderId)
                .filter(idOK)
        )];
        const people = await User.find({
            _id: {
                $in: ids
            }
        })
        .select("name companyName profilePic companyLogo")
        .lean();
        const map = new Map(
            people.map(p => [
                String(p._id),
                p
            ])
        );
        res.json({
            success: true,
            hasMore: rows.length > 100,
            messages: rows.slice(0, 100).flatMap(m => {
                const p = map.get(m.senderId);
                if (!p) return [];
                return [{
                    messageId: String(m._id),
                    senderId: m.senderId,
                    senderName: p.companyName || p.name || "User",
                    senderPic: p.companyLogo || p.profilePic || "",
                    text: m.text ||
                        (
                            m.productId
                                ? "Product attachment"
                                : ""
                        ),
                    createdAt: m.createdAt
                }];
            })
        });
    }));

    /* ================= GENERATE PROFESSIONAL REPLY ================= */

    router.post("/draft", handle(async (req, res) => {
        const item = await incoming(
            req,
            req.body?.messageId
        );
        const instruction = clean(
            req.body?.instruction,
            2000
        );
        if (!instruction) {
            fail("Enter your intended reply.");
        }
        const result = await understandCommand(
            instruction,
            [],
            {
                mode: "replyDraft",
                incomingText: clean(item.text, 3000)
            }
        );
        res.json({
            success: true,
            draft: result.reply
        });
    }));

    /* ================= APPROVED PERSONAL REPLY ================= */

    router.post("/send", handle(async (req, res) => {
        const { messageId, requestId, confirmed } = req.body || {};
        const message = req.body?.message;
        if (
            confirmed !== true ||
            !idOK(requestId) ||
            typeof message !== "string" ||
            !message.trim() ||
            message.length > 4000
        ) {
            fail("Confirm a valid reply.");
        }
        const item = await incoming(req, messageId);
        const senderId = req.agentContext.userId;
        const text = message.trim();
        let existing = await Message
            .findById(requestId)
            .lean();
        if (!existing) {
            try {
                await Message.create({
                    _id: requestId,
                    senderId,
                    receiverId: item.senderId,
                    text,
                    productId: null,
                    readAt: null
                });
            } catch (error) {
                if (error.code !== 11000) {
                    throw error;
                }
                existing = await Message
                    .findById(requestId)
                    .lean();
                if (!existing) {
                    throw error;
                }
            }
        }
        if (
            existing &&
            (
                existing.senderId !== senderId ||
                existing.receiverId !== item.senderId ||
                existing.text !== text
            )
        ) {
            fail("Request ID already used with different message details.", 409);
        }
        await Message.updateOne(
            {
                _id: item._id,
                receiverId: senderId,
                readAt: {
                    $type: 10
                }
            },
            {
                $set: {
                    readAt: new Date()
                }
            }
        );
        res.json({
            success: true,
            answer: "Reply sent successfully."
        });
    }));
    return router;
};