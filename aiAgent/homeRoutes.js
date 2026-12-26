const express = require("express");
const multer = require("multer");
const crypto = require("crypto");
const { PutObjectCommand } = require("@aws-sdk/client-s3");
const SavedCache = require("../models/SavedCache");
const { understandCommand } = require("./geminiService");
const fail = (message, status = 400) => {
    throw Object.assign(new Error(message), { status });
};
const idOK = v =>
    typeof v === "string" &&
    /^[a-f0-9]{24}$/i.test(v);
const text = (v, max) => {
    if (typeof v !== "string" || v.length > max) {
        fail("Invalid text.");
    }
    return v.trim();
};
const TYPES = [
    "Construction material",
    "Labour tool"
];
const CATEGORIES = [
    "Construction & Civil",
    "Architecture & Consultancy",
    "Building Materials",
    "Electrical",
    "Plumbing & Sanitary",
    "HVAC",
    "Interior & Furniture",
    "Flooring & Finishes",
    "Acoustics & Ceiling",
    "Doors, Windows & Glass",
    "Painting & Coating",
    "Wood & Plywood",
    "Hardware & Safety",
    "Heavy Equipment & Transport",
    "Earthwork & Demolition",
    "Landscaping",
    "Survey & Testing",
    "Scaffolding & Formwork",
    "Gates & Fabrication",
    "Security Systems",
    "Manufacturers",
    "Labour Services",
    "Other"
];
const FIELDS = [
    "companyName",
    "companyPhone",
    "aboutCompany",
    "companyLocation",
    "category",
    "tag"
];
const COMPANY_SELECT =
    "companyName companyLogo companyCover companyLocation companyPhone aboutCompany category tag products";

/* ================= IMAGE UPLOAD ================= */

const imageParser = multer({
    storage: multer.memoryStorage(),
    limits: {
        files: 1,
        fileSize: 10 * 1024 * 1024,
        fields: 12,
        fieldSize: 12000
    },
    fileFilter: (req, file, cb) =>
        [
            "image/jpeg",
            "image/png",
            "image/webp"
        ].includes(file.mimetype)
            ? cb(null, true)
            : cb(
                Object.assign(
                    new Error("Choose JPG, PNG or WEBP."),
                    { status: 400 }
                )
            )
}).single("image");

/* ================= HOME AI ROUTES ================= */

module.exports = function createHomeRoutes({
    User,
    Message,
    verifyToken,
    verifyAgentAccess,
    s3
}) {
    const router = express.Router();
    router.use(verifyToken, verifyAgentAccess);

    /* ================= ERROR HANDLER ================= */

    const handle = fn => async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            await fn(req, res);
        } catch (e) {
            console.error("AI Home:", e.name);
            res.status(e.status || 500).json({
                success: false,
                message: e.status
                    ? e.message
                    : "Home operation failed."
            });
        }
    };

    /* ================= COMPANY OWNER PERMISSION ================= */

    const owner = (req, res, next) => {
        const c = req.agentContext;
        if (c.role !== "company" || c.userId !== c.companyId) {
            return res.status(403).json({
                success: false,
                message: "Company owner permission required."
            });
        }
        next();
    };
    const parseImage = (req, res, next) =>
        imageParser(
            req,
            res,
            err => err
                ? res.status(400).json({
                    success: false,
                    message: err.message
                })
                : next()
        );

    /* ================= EXPLICIT CONFIRMATION ================= */

    const confirmed = req => {
        if (req.body?.confirmed !== true && req.body?.confirmed !== "true") {
            fail("Explicit confirmation required.");
        }
    };

    /* ================= COMPANY DETAILS ================= */

    const company = async req => {
        const row = await User.findOne({
            _id: req.agentContext.userId,
            role: "company"
        })
            .select(COMPANY_SELECT)
            .lean();
        if (!row) {
            fail("Company not found.", 404);
        }
        return row;
    };
    const respondCompany = async (
        req,
        res,
        answer
    ) => res.json({
        success: true,
        company: await company(req),
        answer
    });

    /* ================= GET SAVED FEED ================= */

    router.get("/saved", handle(async (req, res) => {
        const rows = await SavedCache.find({
            userId: req.agentContext.userId
        })
            .sort({
                savedAt: -1,
                _id: -1
            })
            .lean();
        const ids = [
            ...new Set(
                rows
                    .map(r =>
                        String(r.companyInfo?._id || "")
                    )
                    .filter(idOK)
            )
        ];
        const vendors = await User.find({
            _id: {
                $in: ids
            }
        })
            .select("projectData._id projectData.projectId projectData.isPublic projectData.feedDescription projectData.tags")
            .lean();
        const map = new Map(
            vendors.map(v => [
                String(v._id),
                v
            ])
        );
        res.json({
            success: true,
            items: rows.map(r => {
                const live = map
                    .get(String(r.companyInfo?._id))
                    ?.projectData?.find(p =>
                        p.isPublic &&
                        [
                            String(p._id),
                            String(p.projectId)
                        ].includes(
                            String(r.projectId)
                        )
                    );
                return {
                    id: String(r._id),
                    projectId: String(r.projectId),
                    projectName: r.projectName || "Saved post",
                    companyName: r.companyInfo?.name || "",
                    city: r.propertyDetails?.location?.city || "",
                    description: r.feedDescription || live?.feedDescription || r.propertyDetails?.about || "",
                    tags: r.tags?.length
                        ? r.tags
                        : live?.tags || [],
                    savedAt: r.savedAt,
                    media: Object
                        .values(r.taskMedia || {})
                        .map(m => m?.url)
                        .filter(Boolean)
                };
            })
        });
    }));

    /* ================= UNSAVE SAVED FEED ================= */

    router.post("/saved/unsave", handle(async (req, res) => {
        confirmed(req);
        const ids = req.body?.ids;
        if (!Array.isArray(ids) || !ids.length || ids.some(id => !idOK(id))) {
            fail("Choose saved posts.");
        }
        const unique = [
            ...new Set(ids)
        ];
        const result = await SavedCache.deleteMany({
            userId: req.agentContext.userId,
            _id: {
                $in: unique
            }
        });
        res.json({
            success: true,
            removed: result.deletedCount,
            answer: `${result.deletedCount} saved post(s) removed.`
        });
    }));

    /* ================= ACTIVE COMPANY EMPLOYEES ================= */

    const employeeFilter = req => ({
        role: "customer",
        usedBy: req.agentContext.companyId,
        isActiveForVendor: {
            $ne: false
        },
        subRole: {
            $exists: true,
            $nin: ["", null]
        }
    });

    /* ================= GET COMPANY DETAIL ================= */

    router.get("/company", owner, handle(async (req, res) => {
        const employees = await User.find(
            employeeFilter(req)
        )
            .select("_id name designation subRole profilePic")
            .sort({
                name: 1
            })
            .lean();
        res.json({
            success: true,
            company: await company(req),
            employees,
            categories: CATEGORIES
        });
    }));

    /* ================= UPDATE COMPANY FIELD ================= */

    router.patch("/company/field", owner, handle(async (req, res) => {
        confirmed(req);
        const { field } = req.body;
        if (!FIELDS.includes(field)) {
            fail("This field cannot be changed by AI.", 403);
        }
        let value = req.body.value;
        if (field === "companyLocation") {
            if (
                typeof value?.lat !== "number" ||
                typeof value?.lng !== "number" ||
                !Number.isFinite(value.lat) ||
                !Number.isFinite(value.lng) ||
                Math.abs(value.lat) > 90 ||
                Math.abs(value.lng) > 180
            ) {
                fail("Choose a valid map pin.");
            }
            value = {
                lat: value.lat,
                lng: value.lng,
                city: text(value.city, 180)
            };
        } else {
            value = text(
                value,
                field === "aboutCompany"
                    ? 270
                    : field === "companyPhone"
                        ? 30
                        : 200
            );
            if (field === "companyName" && !value) {
                fail("Company name is required.");
            }
            if (field === "companyPhone" && value && !/^[+0-9()\s-]{5,30}$/.test(value)) {
                fail("Invalid company phone.");
            }
            if (field === "category" && value && !CATEGORIES.includes(value)) {
                fail("Choose a category.");
            }
        }
        const updated = await User.updateOne(
            {
                _id: req.agentContext.userId,
                role: "company"
            },
            {
                $set: {
                    [field]: value
                }
            }
        );
        if (!updated.matchedCount) {
            fail("Company not found.", 404);
        }
        await respondCompany(
            req,
            res,
            "Company details updated."
        );
    }));

    /* ================= S3 IMAGE UPLOAD ================= */

    const putImage = async file => {
        if (!file) {
            fail("Select an image.");
        }
        const b = file.buffer;
        const jpeg =
            file.mimetype === "image/jpeg" &&
            b[0] === 255 &&
            b[1] === 216 &&
            b[2] === 255;
        const png =
            file.mimetype === "image/png" &&
            b.subarray(0, 8).equals(
                Buffer.from([
                    137,
                    80,
                    78,
                    71,
                    13,
                    10,
                    26,
                    10
                ])
            );
        const webp =
            file.mimetype === "image/webp" &&
            b.toString("ascii", 0, 4) === "RIFF" &&
            b.toString("ascii", 8, 12) === "WEBP";
        if (!jpeg && !png && !webp) {
            fail("Invalid image file.");
        }
        const key = `uploads/${Date.now()}-${crypto.randomInt(1000000000000)}.${jpeg ? "jpg" : png ? "png" : "webp"}`;
        await s3.send(
            new PutObjectCommand({
                Bucket: process.env.AWS_BUCKET_NAME,
                Key: key,
                Body: b,
                ContentType: file.mimetype
            })
        );
        return key;
    };

    /* ================= COMPANY LOGO AND COVER ================= */

    router.post("/company/image", owner, parseImage, handle(async (req, res) => {
        confirmed(req);
        const field = req.body?.field;
        if (
            ![
                "companyLogo",
                "companyCover"
            ].includes(field)
        ) {
            fail("Invalid image field.");
        }
        await company(req);
        const key = await putImage(req.file);
        const uid = req.agentContext.userId;
        const filter =
            field === "companyCover"
                ? {
                    $or: [
                        {
                            _id: uid,
                            role: "company"
                        },
                        {
                            usedBy: uid,
                            role: "customer",
                            subRole: {
                                $exists: true,
                                $nin: ["", null]
                            }
                        }
                    ]
                }
                : {
                    _id: uid,
                    role: "company"
                };
        const result = await User.updateMany(
            filter,
            {
                $set: {
                    [field]: key
                }
            }
        );
        if (!result.matchedCount) {
            fail("Company not found.", 404);
        }
        await respondCompany(
            req,
            res,
            "Company image updated."
        );
    }));

    /* ================= PRODUCT CATALOGUE ================= */

    router.post("/company/product", owner, parseImage, handle(async (req, res) => {
        confirmed(req);
        const { operation, productId } = req.body;
        if (
            ![
                "create",
                "edit",
                "delete"
            ].includes(operation) ||
            !idOK(productId)
        ) {
            fail("Invalid product selection.");
        }
        const uid = req.agentContext.userId;
        const row = await company(req);
        const existing = (row.products || [])
            .find(p =>
                String(p._id) === productId
            );
        /* ================= DELETE PRODUCT ================= */
        if (operation === "delete") {
            await User.updateOne(
                {
                    _id: uid,
                    role: "company"
                },
                {
                    $pull: {
                        products: {
                            _id: productId
                        }
                    }
                }
            );
            return respondCompany(
                req,
                res,
                "Product removed from catalogue."
            );
        }
        /* ================= VALIDATE PRODUCT ================= */
        const name = text(
            req.body.name,
            160
        );
        const price = text(
            req.body.price,
            32
        );
        if (!name || !/^\d+(\.\d{1,2})?$/.test(price) || !Number.isFinite(Number(price))) {
            fail("Enter a product name and valid nonnegative price.");
        }
        let type;
        try {
            type = JSON.parse(req.body.type);
        } catch {
            fail("Choose product type.");
        }
        if (!Array.isArray(type) || !type.length || type.some(t => !TYPES.includes(t))) {
            fail("Choose a valid product type.");
        }
        type = [
            ...new Set(type)
        ];
        /* ================= DUPLICATE PREVENTION ================= */
        if (
            operation === "create" &&
            existing
        ) {
            if (
                existing.name !== name ||
                existing.price !== price ||
                JSON.stringify(existing.type) !==
                    JSON.stringify(type)
            ) {
                fail("Product request already used.", 409);
            }
            return respondCompany(
                req,
                res,
                "Product already created."
            );
        }
        if (
            operation === "edit" &&
            !existing
        ) {
            fail("Product changed or removed. Reload catalogue.", 409);
        }
        const image = req.file
            ? await putImage(req.file)
            : existing?.image || "";
        /* ================= CREATE PRODUCT ================= */
        if (operation === "create") {
            const result = await User.updateOne(
                {
                    _id: uid,
                    role: "company",
                    "products._id": {
                        $ne: productId
                    }
                },
                {
                    $push: {
                        products: {
                            _id: productId,
                            name,
                            price,
                            type,
                            image
                        }
                    }
                }
            );
            if (!result.matchedCount) {
                fail("Product request already used. Reload catalogue.", 409);
            }
        } else {
            /* ================= EDIT PRODUCT ================= */
            const fields = {
                "products.$.name": name,
                "products.$.price": price,
                "products.$.type": type
            };
            if (req.file) {
                fields["products.$.image"] = image;
            }
            const result = await User.updateOne(
                {
                    _id: uid,
                    role: "company",
                    "products._id": productId
                },
                {
                    $set: fields
                }
            );
            if (!result.matchedCount) {
                fail("Product changed or removed. Reload catalogue.", 409);
            }
        }
        await respondCompany(
            req,
            res,
            operation === "create"
                ? "Product created."
                : "Product updated."
        );
    }));

    /* ================= EMPLOYEE VALIDATION ================= */

    const employee = async (req, id) => {
        if (
            !idOK(id) ||
            !await User.exists({
                ...employeeFilter(req),
                _id: id
            })
        ) {
            fail("Employee not found in your active company.", 404);
        }
    };

    /* ================= PROFESSIONAL EMPLOYEE MESSAGE ================= */

    router.post("/company/draft", owner, handle(async (req, res) => {
        await employee(req, req.body.employeeId);
        const instruction = text(req.body.instruction, 2000);
        if (!instruction) {
            fail("Enter your message.");
        }
        const result = await understandCommand(
            instruction,
            [],
            {
                mode: "replyDraft",
                incomingText: ""
            }
        );
        res.json({
            success: true,
            draft: result.reply
        });
    }));

    /* ================= SEND CONFIRMED EMPLOYEE MESSAGE ================= */

    router.post("/company/send", owner, handle(async (req, res) => {
        confirmed(req);
        const { employeeId, requestId } = req.body;
        const message = text(req.body.message, 4000);
        if (!idOK(requestId) || !message) {
            fail("Confirm a valid message.");
        }
        await employee(req, employeeId);
        const senderId = req.agentContext.userId;
        let old = await Message
            .findById(requestId)
            .lean();
        if (!old) {
            try {
                await Message.create({
                    _id: requestId,
                    senderId,
                    receiverId: employeeId,
                    text: message,
                    productId: null,
                    readAt: null
                });
            } catch (e) {
                if (e.code !== 11000) {
                    throw e;
                }
                old = await Message
                    .findById(requestId)
                    .lean();
                if (!old) {
                    throw e;
                }
            }
        }
        if (
            old &&
            (
                String(old.senderId) !== senderId ||
                String(old.receiverId) !== employeeId ||
                old.text !== message
            )
        ) {
            fail("Message request already used.", 409);
        }
        res.json({
            success: true,
            answer: "Message sent to employee."
        });
    }));
    return router;
};