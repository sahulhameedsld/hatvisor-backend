const express = require("express");
const mongoose = require("mongoose");
const multer = require("multer");
const crypto = require("crypto");
const { PutObjectCommand } = require("@aws-sdk/client-s3");
const { listProjects } = require("./projectService");
const { understandCommand } = require("./geminiService");

/* ================= HELPERS ================= */

const fail = (message, status = 400) => {
    throw Object.assign(new Error(message), { status });
};
const str = (v, max = 200) =>
    typeof v === "string" ? v.trim().slice(0, max) : "";
const id = v => {
    if (
        typeof v !== "string" ||
        !/^[a-f0-9]{24}$/i.test(v)
    ) {
        fail("Invalid ID");
    }
    return new mongoose.Types.ObjectId(v);
};
const same = (a, b) => String(a) === String(b);
const day = v => {
    const d = new Date(v);
    return v && Number.isFinite(d.getTime())
        ? new Intl.DateTimeFormat("en-CA", {
            timeZone: "Asia/Kolkata",
            year: "numeric",
            month: "2-digit",
            day: "2-digit"
        }).format(d)
        : "";
};
const normalize = v =>
    str(v, 200)
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
const matches = (q, name) => !q || normalize(name).includes(normalize(q));
const field = section => {
    if (section === "production") return "productionData";
    if (section === "material") return "materialData";
    fail("Select Production or Material");
};
const checkProduction = (company, section) => {
    if (
        section === "production" &&
        company.dashboardSettings?.modules?.production === false
    ) {
        fail(
            "Production module is disabled. " +
            "Open Profile > Settings > Company Dashboard Settings > Modules Control. " +
            "Enable Production and tap Save Dashboard Settings. " +
            "Only the company owner can change this setting.",
            403
        );
    }
};
const confirmation = body => {
    if (body.confirmed !== true && body.confirmed !== "true") {
        fail("Explicit confirmation required");
    }
};

/* ================= COMPANY ACCESS ================= */

const scope = c => ({
    $or: [
        {
            _id: c.companyId,
            role: "company"
        },
        {
            usedBy: c.companyId,
            role: "customer",
            subRole: {
                $exists: true,
                $nin: ["", null]
            }
        }
    ]
});
const getCompany = async (User, c, session = null) => {
    const company = await User.findOne({
        _id: c.companyId,
        role: "company"
    })
        .select("productionData materialData projectData dashboardSettings")
        .session(session)
        .lean();
    if (!company) {
        fail("Company not found", 404);
    }
    return company;
};
const projectKeys = async (User, c, session = null) => {
    const result = await listProjects({
        User,
        context: c,
        session
    });
    return new Set(
        result.projects.map(p => String(p.projectId))
    );
};
const ownProject = (company, keys, p) =>
    p.inProject === true &&
    same(p.projectId || p._id, p._id) &&
    keys.has(String(p._id)) &&
    ![
        ...(p.propertyOwners || []),
        ...(p.supportSources || [])
    ].some(x => same(x._id || x, company._id));

/* ================= PRODUCT CARD ================= */

const itemCard = (row, section, c) => ({
    id: String(row._id),
    section,
    productName: row.productName || "",
    qty: row.qty ?? "",
    description: row.description || "",
    images: [
        row.images?.[0] || "",
        row.images?.[1] || ""
    ],
    createdAt: row.createdAt || null,
    updatedAt: row.updatedAt || null,
    likeCount: (row.likedBy || []).length,
    liked: (row.likedBy || []).some(
        x => same(x.userId, c.userId)
    ),
    comments: (row.comments || []).map(x => ({
        id: String(x._id),
        name: x.userName || "User",
        text: x.text || "",
        createdAt: x.createdAt
    }))
});
const time = p => new Date(p.updatedAt || p.createdAt || 0).getTime() || 0;

/* ================= ENTERPRISE OVERVIEW ================= */

async function getEnterpriseOverview({ User, context: c}) {
    const company = await getCompany(User, c);
    const keys = await projectKeys(User, c);
    const productionEnabled = company.dashboardSettings?.modules?.production !== false;
    const production = productionEnabled
        ? (company.productionData || []).map(
            x => itemCard(x, "production", c)
        )
        : [];
    const materials = (company.materialData || []).map(
        x => itemCard(x, "material", c)
    );
    const projects = (company.projectData || [])
        .filter(p => ownProject(company, keys, p))
        .map(p => ({
            id: String(p._id),
            projectName: p.projectName || "",
            cover: p.cover || "",
            status: p.status || "onprogress",
            isPublic: p.isPublic === true,
            postedAt: p.postedAt || null,
            feedDescription: p.feedDescription || "",
            tags: p.tags || [],
            city: p.propertyDetails?.location?.city || "",
            about: p.propertyDetails?.about || "",
            views: [
                "frontView",
                "backView",
                "leftView",
                "rightView",
                "ceilingView",
                "floorView"
            ].map(name => ({
                name,
                url: p.taskMedia?.[name]?.url || "",
                fileType:
                    p.taskMedia?.[name]?.fileType || "image"
            }))
        }));
    production.sort((a, b) => time(b) - time(a));
    return {
        success: true,
        productionEnabled,
        production,
        materials,
        projects,
        today: production.filter(
            p => day(p.createdAt) === day(new Date())
        ),
        latest: production[0] || null
    };
}

/* ================= AI COMMAND HANDLING ================= */

async function prepareEnterpriseAction({ User, context, params }) {
    const ops = [
        "overview",
        "today",
        "count",
        "quantity",
        "find",
        "create",
        "edit",
        "delete",
        "publish",
        "like",
        "comment"
    ];
    const operation = ops.includes(params.operation)
        ? params.operation
        : "overview";
    const section =
        operation === "publish"
            ? "projects"
            : ["today", "like", "comment"].includes(operation)
                ? "production"
                : [
                    "production",
                    "material",
                    "projects",
                    "products"
                ].includes(params.section)
                    ? params.section
                    : "products";
    const query = str(
        params.query ||
        params.productName ||
        params.projectName,
        200
    );
    const report = await getEnterpriseOverview({
        User,
        context
    });
    const pool =
        section === "production"
            ? report.production
            : section === "material"
                ? report.materials
                : section === "projects"
                    ? report.projects
                    : [
                        ...report.production,
                        ...report.materials
                    ];
    let answer = "Review the Enterprise records below.";
    if (
        section === "production" && !report.productionEnabled) {
        return {
            success: true,
            action: "CHAT",
            status: "manual_help",
            answer:
                "Production module is disabled. " +
                "Open Profile > Settings > Company Dashboard Settings > Modules Control. " +
                "Enable Production and tap Save Dashboard Settings. " +
                "Only the company owner can change this setting.",
            data: null
        };
    }

    /* ================= TODAY / LATEST PRODUCTION ================= */

    if (operation === "today") {
        const matchingToday = report.today.filter(
            p => matches(query, p.productName)
        );
        const latest = report.production.find(
            p => matches(query, p.productName)
        );
        const rows = matchingToday.length
            ? matchingToday
            : latest
                ? [latest]
                : [];
        answer = matchingToday.length
            ? "Production records created today: "
            : latest
                ? `No matching production created today. Latest ${latest.updatedAt ? "updated" : "created"} record: `
                : "No production records found.";
        answer += rows
            .slice(0, 20)
            .map(p => `${p.productName}: ${p.qty}`)
            .join("; ");
        if (rows.length > 20) {
            answer += ". More records below.";
        }
    }

    /* ================= COUNT ================= */

    else if (operation === "count") {
        answer = section === "products"
        ? `Production records: ${
            report.productionEnabled
                ? report.production.length
                : "disabled"
        }; Third-party materials: ${report.materials.length}.`
        : `${
            pool.filter(p =>
                matches(
                    query,
                    p.productName || p.projectName
                )
            ).length
        } matching ${section} records.`;
    }

    /* ================= QUANTITY ================= */

    else if (operation === "quantity") {
        const totals = new Map();
        for (const p of pool.filter(
            p => p.section && matches(query, p.productName)
        )) {
            if (
                p.qty === "" || !Number.isFinite(Number(p.qty))
            ) continue;
            const k = p.section + " — " + p.productName;
            totals.set(
                k,
                (totals.get(k) || 0) + Number(p.qty)
            );
        }
        answer = totals.size
            ? [...totals]
                .slice(0, 20)
                .map(([k, v]) => k + ": " + v)
                .join("\n")
            : "No matching quantity records.";
    }

    /* ================= PRODUCT SEARCH ================= */

    else if (
        query &&
        !["create", "publish"].includes(operation)
    ) {
        const rows = pool.filter(
            p => matches(
                query,
                p.productName || p.projectName
            )
        );
        answer = rows.length
            ? rows.slice(0, 10).map(p =>
                p.section
                    ? `${p.productName} — ${p.section}, qty ${p.qty}`
                    : p.projectName
            ).join("\n")
            : "No exact or partial name match. Search or select a record below.";
    }
    else if (operation === "publish") {
        answer = "Choose your project and review its public feed preview.";
    }
    else if (operation === "create") {
        answer = "Fill in the product details, description and optional images, then confirm.";
    }
    return {
        success: true,
        action: "COMPANY_DASHBOARD",
        status: "company_enterprise_workflow",
        answer,
        data: {
            operation,
            section,
            query,
            productName: str(
                params.productName ||
                (operation === "create" ? query : ""),
                200
            ),
            qty:
                typeof params.qty === "number" ||
                typeof params.qty === "string"
                    ? String(params.qty).slice(0, 32)
                    : "",
            description: str(params.description, 1000)
        }
    };
}

/* ================= TRANSACTION ================= */

async function tx(fn) {
    const session = await mongoose.startSession();
    try {
        let result;
        await session.withTransaction(async () => {
            result = await fn(session);
        });
        return result;
    } finally {
        await session.endSession();
    }
}

/* ================= PRODUCT VALIDATION ================= */

const values = b => {
    const productName = str(b.productName, 200);
    const qty = Number(b.qty);
    if (
        !productName ||
        !String(b.qty ?? "").trim() ||
        !Number.isFinite(qty) ||
        qty < 0
    ) {
        fail("Enter a product name and valid non-negative quantity");
    }
    return {
        productName,
        qty,
        description: str(b.description, 1000)
    };
};

/* ================= IMAGE UPLOAD ================= */

const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        files: 2,
        fileSize: 10 * 1024 * 1024,
        fields: 12,
        fieldSize: 8192
    }
}).fields([
    { name: "image0", maxCount: 1 },
    { name: "image1", maxCount: 1 }
]);

async function uploadImages(s3, files) {
    const out = {};
    for (const i of [0, 1]) {
        const file = files?.["image" + i]?.[0];
        if (!file) continue;
        const b = file.buffer;
        const ext =
            b[0] === 255 &&
            b[1] === 216 &&
            b[2] === 255
                ? "jpg"
                : b.subarray(0, 8).equals(
                    Buffer.from([
                        137, 80, 78, 71, 13, 10, 26, 10
                    ])
                )
                    ? "png"
                    : b.toString("ascii", 0, 4) === "RIFF" &&
                      b.toString("ascii", 8, 12) === "WEBP"
                        ? "webp"
                        : "";
        if (!ext) {
            fail("Select JPG, PNG or WEBP images");
        }
        const filename =
            Date.now() +
            "-" +
            crypto.randomUUID() +
            "." +
            ext;
        await s3.send(new PutObjectCommand({
            Bucket: process.env.AWS_BUCKET_NAME,
            Key: "uploads/" + filename,
            Body: b,
            ContentType:
                "image/" + (ext === "jpg" ? "jpeg" : ext)
        }));
        out[i] = filename;
    }
    return out;
}

/* ================= ROUTER ================= */

function createCompanyEnterpriseRoutes({ User, verifyToken, verifyAgentAccess, s3 }) {
    const router = express.Router();
    router.use(verifyToken, verifyAgentAccess);
    const handle = fn => async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            res.json(await fn(req, req.agentContext));
        } catch (e) {
            console.error("AI Enterprise:", e.name);
            res.status(
                e.status ||
                (e instanceof multer.MulterError ? 400 : 500)
            ).json({
                success: false,
                message: e.status
                    ? e.message
                    : e instanceof multer.MulterError
                        ? "Image limit exceeded"
                        : "Enterprise operation failed"
            });
        }
    };

    /* ================= GET ENTERPRISE DATA ================= */

    router.get("/overview", handle((req, c) =>
        getEnterpriseOverview({
            User,
            context: c
        })
    ));
    const parse = (req, res, next) =>
        upload(req, res, e =>
            e
                ? res.status(400).json({
                    success: false,
                    message: "Invalid upload or image exceeds 10 MB"
                })
                : next()
        );

    /* ================= CREATE PRODUCTION / MATERIAL ================= */

    router.post("/items/:section", parse, handle(async (req, c) => {
        confirmation(req.body);
        const section = req.params.section;
        const key = field(section);
        const v = values(req.body);
        checkProduction(
            await getCompany(User, c),
            section
        );
        const itemId = id(req.body.requestId);
        const images = await uploadImages(s3, req.files);
        return tx(async session => {
            const company = await getCompany(
                User,
                c,
                session
            );
            checkProduction(company, section);
            if (
                company[key].some(
                    x => same(x._id, itemId)
                )
            ) {
                fail("This record already exists. Refresh the list.", 409);
            }
            const row = {
                ...v,
                _id: itemId,
                images: [
                    images[0] || "",
                    images[1] || ""
                ],
                createdAt: new Date(),
                ...(section === "production"
                    ? {
                        qty: String(v.qty),
                        likedBy: [],
                        comments: [],
                        updatedAt: new Date()
                    }
                    : {}
                )
            };
            await User.updateMany(
                scope(c),
                {
                    $push: {
                        [key]: {
                            $each: [row],
                            $position: 0
                        }
                    }
                },
                {
                    session,
                    runValidators: true
                }
            );
            return {
                success: true,
                answer:
                    v.productName +
                    " added to " +
                    section +
                    " successfully."
            };
        });
    }));

    /* ================= ITEM HELPERS ================= */

    const item = (company, key, itemId) => {
        const row = (company[key] || []).find(
            x => same(x._id, itemId)
        );
        if (!row) {
            fail("Record not found", 404);
        }
        return row;
    };
    const filter = (c, key, itemId) => ({
        ...scope(c),
        [key + "._id"]: itemId
    });
    const fresh = (row, expectedQty, expectedName) => {
        if (
            String(row.qty ?? "") !== String(expectedQty ?? "") ||
            (row.productName || "") !== expectedName
        ) {
            fail("Record changed. Refresh before confirming.", 409);
        }
    };

    /* ================= EDIT / OVERWRITE ================= */

    router.put(
        "/items/:section/:id",
        parse,
        handle(async (req, c) => {
            confirmation(req.body);
            const section = req.params.section;
            const key = field(section);
            const itemId = id(req.params.id);
            const v = values(req.body);
            const company = await getCompany(User, c);
            checkProduction(company, section);
            fresh(
                item(company, key, itemId),
                req.body.expectedQty,
                req.body.expectedName
            );
            const files = await uploadImages(
                s3,
                req.files
            );
            return tx(async session => {
                const company = await getCompany(
                    User,
                    c,
                    session
                );
                checkProduction(company, section);
                const row = item(company, key, itemId);
                fresh(
                    row,
                    req.body.expectedQty,
                    req.body.expectedName
                );
                const prefix = key + ".$[x].";
                const set = {
                    [prefix + "productName"]: v.productName,
                    [prefix + "qty"]:
                        section === "production"
                            ? String(v.qty)
                            : v.qty,
                    [prefix + "description"]: v.description,
                    [prefix + "images"]: [
                        files[0] || row.images?.[0] || "",
                        files[1] || row.images?.[1] || ""
                    ]
                };
                if (section === "production") {
                    set[prefix + "updatedAt"] = new Date();
                    if (Object.keys(files).length) {
                        set[prefix + "likedBy"] = [];
                    }
                }
                await User.updateMany(
                    filter(c, key, itemId),
                    {
                        $set: set
                    },
                    {
                        arrayFilters: [
                            { "x._id": itemId }
                        ],
                        session,
                        runValidators: true
                    }
                );
                return {
                    success: true,
                    answer:
                        v.productName +
                        " updated successfully."
                };
            });
        })
    );

    /* ================= DELETE PRODUCT ================= */

    router.delete(
        "/items/:section/:id",
        handle(async (req, c) => {
            confirmation(req.body);
            const section = req.params.section;
            const key = field(section);
            const itemId = id(req.params.id);
            return tx(async session => {
                const company = await getCompany(
                    User,
                    c,
                    session
                );
                checkProduction(company, section);
                const row = item(company, key, itemId);
                fresh(
                    row,
                    req.body.expectedQty,
                    req.body.expectedName
                );
                await User.updateMany(
                    filter(c, key, itemId),
                    {
                        $pull: {
                            [key]: {
                                _id: itemId
                            }
                        }
                    },
                    { session }
                );
                return {
                    success: true,
                    answer:
                        row.productName +
                        " removed from " +
                        section +
                        "."
                };
            });
        })
    );

    /* ================= PRODUCTION LIKE / COMMENT ================= */

    router.post(
        "/production/:id/interaction",
        handle(async (req, c) => {
            confirmation(req.body);
            const itemId = id(req.params.id);
            const key = "productionData";
            return tx(async session => {
                const company = await getCompany(
                    User,
                    c,
                    session
                );
                checkProduction(company, "production");
                const row = item(company, key, itemId);
                const actor = await User.findById(c.userId)
                    .select("name profilePic subRole")
                    .session(session)
                    .lean();
                if (!actor) {
                    fail("User not found", 404);
                }
                let update;
                let answer;
                if (
                    req.body.operation === "like" &&
                    typeof req.body.liked === "boolean"
                ) {
                    const likes = (row.likedBy || [])
                        .filter(
                            x => !same(x.userId, c.userId)
                        );
                    if (req.body.liked) {
                        likes.push({
                            userId: actor._id,
                            subRole: actor.subRole || "company"
                        });
                    }
                    update = {
                        likedBy: likes
                    };
                    answer = req.body.liked
                        ? "Production liked."
                        : "Like removed.";
                }
                else if (req.body.operation === "comment") {
                    const text = str(req.body.text, 500);
                    if (!text) {
                        fail("Enter a comment");
                    }
                    const commentId = id(req.body.requestId);
                    const comments = row.comments || [];
                    if (
                        !comments.some(
                            x => same(x._id, commentId)
                        )
                    ) {
                        comments.push({
                            _id: commentId,
                            userId: actor._id,
                            subRole: actor.subRole || "company",
                            text,
                            userName: actor.name || "User",
                            userPic: actor.profilePic || "",
                            createdAt: new Date()
                        });
                    }
                    update = {
                        comments
                    };
                    answer = "Comment posted.";
                }
                else {
                    fail("Invalid interaction");
                }
                const set = {};
                for (const [k, v] of Object.entries(update)) {
                    set[key + ".$[x]." + k] = v;
                }
                await User.updateMany(
                    filter(c, key, itemId),
                    {
                        $set: set
                    },
                    {
                        arrayFilters: [
                            { "x._id": itemId }
                        ],
                        session,
                        runValidators: true
                    }
                );
                return {
                    success: true,
                    answer
                };
            });
        })
    );

    /* ================= OWN PROJECT VALIDATION ================= */

    async function project(c, projectId, session = null) {
        const company = await getCompany(
            User,
            c,
            session
        );
        const allowed = await projectKeys(
            User,
            c,
            session
        );
        const p = company.projectData.find(
            x =>
                same(x._id, projectId) &&
                ownProject(company, allowed, x)
        );
        if (!p) {
            fail("Own project access required", 403);
        }
        return p;
    }

    /* ================= AI DESCRIPTION & TAG SUGGESTION ================= */

    router.post(
        "/projects/:id/suggest",
        handle(async (req, c) => {
            const p = await project(
                c,
                id(req.params.id)
            );
            const fallback =
                p.projectName +
                " — " +
                (
                    p.status === "completed"
                        ? "Completed project."
                        : "Project in progress."
                );
            const tags = [
                "#Project",
                p.status === "completed"
                    ? "#Completed"
                    : "#WorkInProgress"
            ];
            let description = fallback;
            try {
                const draft = await understandCommand(
                    JSON.stringify({
                        projectName: p.projectName,
                        status: p.status,
                        about: p.propertyDetails?.about || ""
                    }),
                    [],
                    {
                        mode: "enterpriseCaption"
                    }
                ); 
                description = str(draft.reply, 400) || fallback;
                if (Array.isArray(draft.params?.tags)) {
                    const suggested = draft.params.tags
                        .filter(t => typeof t === "string")
                        .slice(0, 8);
                    if (suggested.length) {
                        return {
                            success: true,
                            description,
                            tags: suggested
                        };
                    }
                }
            } catch (e) {
                console.error("Enterprise caption fallback:", e.name);
            }
            return {
                success: true,
                description,
                tags
            };
        })
    );

    /* ================= PUBLISH PROJECT ================= */

    router.post(
        "/projects/:id/publish",
        handle(async (req, c) => {
            confirmation(req.body);
            const projectId = id(req.params.id);
            const description = str(req.body.description, 400);
            if (!description) {
                fail("Review the feed description");
            }
            const tags = [
                ...new Set(
                    (
                        Array.isArray(req.body.tags)
                            ? req.body.tags
                            : []
                    )
                        .map(t =>
                            str(t, 40).replace(/^#+/, "")
                        )
                        .filter(t =>
                            /^[\p{L}\p{N}_-]+$/u.test(t)
                        )
                        .map(t => "#" + t)
                )
            ].slice(0, 10);
            return tx(async session => {
                const p = await project(
                    c,
                    projectId,
                    session
                );
                if (p.isPublic) {
                    fail("Project is already public", 409);
                }
                const result = await User.updateOne(
                    {
                        _id: c.companyId,
                        role: "company",
                        projectData: {
                            $elemMatch: {
                                _id: projectId,
                                isPublic: {
                                    $ne: true
                                }
                            }
                        }
                    },
                    {
                        $set: {
                            "projectData.$.isPublic": true,
                            "projectData.$.postedAt": new Date(),
                            "projectData.$.feedDescription": description,
                            "projectData.$.tags": tags
                        }
                    },
                    {
                        session,
                        runValidators: true
                    }
                );
                if (result.modifiedCount !== 1) {
                    fail("Project publishing failed", 409);
                }
                return {
                    success: true,
                    answer: p.projectName + " published to Home Feed successfully."
                };
            });
        })
    );
    return router;
}

module.exports = createCompanyEnterpriseRoutes;
module.exports.prepareEnterpriseAction = prepareEnterpriseAction;