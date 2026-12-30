const express = require("express");
const mongoose = require("mongoose");
const multer = require("multer");
const bcrypt = require("bcrypt");
const crypto = require("crypto");
const { PutObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");
const { normalizeRole } = require("./agentPermissions");

/* ================= HELPERS ================= */

const fail = (message, status = 400, code) => {
    throw Object.assign(new Error(message), { status, code });
};
const idOK = v => typeof v === "string" && /^[a-f0-9]{24}$/i.test(v);
const phoneOK = v => typeof v === "string" && /^\+?\d{10,15}$/.test(v);
const str = (v, max = 200) => typeof v === "string" ? v.trim().slice(0, max) : "";
const today = () => new Date().toISOString().slice(0, 10);
const dateKey = v => {
    if (!v) return "";
    const d = new Date(v);
    return Number.isFinite(d.getTime())
        ? d.toISOString().slice(0, 10)
        : "";
};
const validDate = v => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && dateKey(v) === v;
const days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000) + 1;
const WEEK = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const ROLES = [
    "super admin",
    "admin",
    "project manager",
    "inventory manager",
    "executive"
];
const GENERAL = [
    "Leave",
    "Half Day",
    "Meeting",
    "Permission",
    "On Duty"
];

/* ================= EMPLOYEE PERMISSIONS ================= */

const owner = c => c.role === "company" && c.userId === c.companyId;
const manager = c => owner(c) || ["superadmin", "admin"].includes(c.subRole);
const rank = r => ({
    superadmin: 3,
    admin: 2,
    projectmanager: 1,
    inventorymanager: 1,
    executive: 1
})[normalizeRole(r)] || 0;
const ceiling = c => owner(c) ? 4 : rank(c.subRole);
const canManage = (c, w) =>
    manager(c) &&
    String(w._id) !== c.userId &&
    w.role === "customer" &&
    rank(w.subRole) > 0 &&
    ceiling(c) > rank(w.subRole);
const canLeave = (c, w) =>
    String(w._id) === c.userId ||
    (
        manager(c) &&
        w.role === "customer" &&
        (owner(c) || ceiling(c) >= rank(w.subRole))
    );
const scope = c => ({
    role: "customer",
    usedBy: c.companyId,
    isActiveForVendor: { $ne: false },
    subRole: {
        $in: [
            /^super\s*admin$/i,
            /^admin$/i,
            /^project\s*manager$/i,
            /^inventory\s*manager$/i,
            /^executive$/i
        ]
    }
});
const rosterFilter = c => ({
    $or: [
        { _id: c.companyId, role: "company" },
        scope(c)
    ]
});
const SELECT =
    "_id role name phone designation subRole profilePic " +
    "usedBy isActiveForVendor weekOff sickLeave casualLeave " +
    "sickLeaves casualLeaves generalLeaves";

/* ================= LEAVE RECORDS ================= */

const leaveList = w => [
    ...(w.generalLeaves || []).map(l => ({
        ...l,
        category: "general",
        status: l.type || "Leave"
    })),
    ...(w.sickLeaves || []).map(l => ({
        ...l,
        category: "sick",
        status: "Sick Leave"
    })),
    ...(w.casualLeaves || []).map(l => ({
        ...l,
        category: "casual",
        status: "Casual Leave"
    }))
].map(l => {
    const start = dateKey(l.startDate);
    const end = dateKey(l.endDate);
    return {
        category: l.category,
        status: l.status,
        start,
        end,
        duration:
            validDate(start) &&
            validDate(end) &&
            end >= start
                ? days(start, end)
                : 0,
        reason: str(l.reason, 1000)
    };
}).filter(l => l.duration > 0);
const balance = (w, type) => {
    const allowance = Math.max(
        0,
        Number(w[type + "Leave"]) || 0
    );
    const used = (w[type + "Leaves"] || []).length;
    return {
        allowance,
        used,
        remaining: Math.max(0, allowance - used)
    };
};

/* ================= EMPLOYEE CARD ================= */

function employeeCard(w, c, date) {
    const records = leaveList(w);
    const current = records.find(
        l => l.start <= date && date <= l.end
    );
    const i = new Date(date).getUTCDay();
    const full = new Date(date).toLocaleDateString(
        "en-US",
        {
            weekday: "long",
            timeZone: "UTC"
        }
    );
    const off = (w.weekOff || []).some(
        v => v === WEEK[i] || v === full
    );
    const privateAccess = canLeave(c, w);
    const safe = l => l ? {
        ...l,
        reason: privateAccess ? l.reason : ""
    } : null;
    return {
        _id: String(w._id),
        name: w.name || "Employee",
        phone: w.phone || "",
        designation: w.designation || (w.role === "company" ? "Owner" : ""),
        subRole: w.subRole || (w.role === "company" ? "Owner" : ""),
        profilePic: w.profilePic || "",
        isOwner: w.role === "company",
        self: String(w._id) === c.userId,
        canManage: canManage(c, w),
        canLeave: privateAccess,
        status: off
            ? "WeekOff"
            : current?.status || "Present",
        currentLeave: safe(current),
        weekOff: w.weekOff || [],
        sick: balance(w, "sick"),
        casual: balance(w, "casual"),
        leaves: privateAccess ? records.map(safe) : []
    };
}

/* ================= ATTENDANCE OVERVIEW ================= */

async function getEmployeeOverview({
    User,
    context: c,
    date = today()
}) {
    if (!validDate(date)) {
        fail("Enter a valid date.");
    }
    const company = await User.findOne({
        _id: c.companyId,
        role: "company"
    })
        .select(SELECT + " dashboardSettings.modules.employees")
        .lean();
    if (!company) {
        fail("Company not found.", 404);
    }
    if (company.dashboardSettings?.modules?.employees === false) {
        fail(
            "Employees module is disabled. " +
            "Open Profile > Settings > Company Dashboard Settings > Modules Control. " +
            "Enable Employees and tap Save Dashboard Settings. " +
            "Only the company owner can change this setting.",
            403
        );
    }
    const workers = await User.find(scope(c))
        .select(SELECT)
        .sort({ name: 1 })
        .lean();
    const rows = [company, ...workers].map(
        w => employeeCard(w, c, date)
    );
    const count = name => rows.filter(r => r.status === name).length;
    const sick = count("Sick Leave");
    const casual = count("Casual Leave");
    const general = count("Leave");
    return {
        success: true,
        date,
        canManage: manager(c),
        roles: ROLES.filter(
            r => rank(r) < ceiling(c)
        ),
        employees: workers.length,
        total: rows.length,
        rows,
        counts: {
            present: count("Present"),
            sick,
            casual,
            general,
            leave: sick + casual + general,
            weekOff: count("WeekOff"),
            other: rows.length -
                count("Present") -
                sick - casual - general -
                count("WeekOff")
        }
    };
}

/* ================= VALIDATION ================= */

const confirm = req => {
    if (req.body?.confirmed !== true && req.body?.confirmed !== "true") {
        fail("Explicit confirmation required.");
    }
};
const quota = v => {
    if (
        String(v ?? "").trim() === "" ||
        !Number.isInteger(Number(v)) ||
        Number(v) < 0 ||
        Number(v) > 366
    ) {
        fail("Enter a leave allowance of 0–366.");
    }
    return Number(v);
};
const roleValue = (v, c) => {
    const role = ROLES.find(r => normalizeRole(r) === normalizeRole(v));
    if (!role || rank(role) >= ceiling(c)) {
        fail("You cannot grant this employee role.", 403);
    }
    return role;
};
const onboardFields = (body, c) => {
    const designation = str(body.designation, 120);
    if (
        !designation ||
        !Array.isArray(body.weekOff) ||
        body.weekOff.some(v => !WEEK.includes(v))
    ) {
        fail("Enter designation and valid week-off days.");
    }
    return {
        designation,
        subRole: roleValue(body.subRole, c),
        sickLeave: quota(body.sickLeave),
        casualLeave: quota(body.casualLeave),
        weekOff: [...new Set(body.weekOff)]
    };
};

/* ================= COMPANY DATA SYNC ================= */

const copyCompany = (company, create) => ({
    projectData: (company.projectData || []).map(
        p => create ? { ...p, inProject: true } : p
    ),
    supplyData: company.supplyData || [],
    importData: company.importData || [],
    productionData: company.productionData || [],
    materialData: company.materialData || []
});
const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        files: 1,
        fileSize: 8 * 1024 * 1024,
        fields: 12,
        fieldSize: 2000
    }
}).single("dp");
const txn = async fn => {
    const s = await mongoose.startSession();
    let result;
    try {
        await s.withTransaction(async () => {
            result = await fn(s);
        });
        return result;
    } finally {
        await s.endSession();
    }
};

/* ================= EMPLOYEE AI ROUTES ================= */

function createCompanyEmployeeRoutes({ User, Message, verifyToken, verifyAgentAccess, s3 }) {
    const router = express.Router();
    router.use(verifyToken, verifyAgentAccess);
    const handle = fn => async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            const c = req.agentContext;
            const company = await User.findOne({
                _id: c.companyId,
                role: "company"
            })
                .select("dashboardSettings.modules.employees")
                .lean();
            if (!company) {
                fail("Company not found.", 404);
            }
            if (company.dashboardSettings?.modules?.employees === false) {
                fail(
                    "Employees module is disabled. " +
                    "Open Profile > Settings > Company Dashboard Settings > Modules Control. " +
                    "Enable Employees and tap Save Dashboard Settings. " +
                    "Only the company owner can change this setting.",
                    403
                );
            }
            await fn(req, res, c);
        } catch (e) {
            console.error("AI company employees:", e.name, e.code || "");
            res.status(
                e.code === 11000 ? 409 : e.status || 500
            ).json({
                success: false,
                code: e.code === 11000
                    ? "DUPLICATE"
                    : e.status ? e.code : undefined,
                message: e.code === 11000
                    ? "Phone number or request already exists."
                    : e.status
                        ? e.message
                        : "Employee operation failed."
            });
        }
    };

    /* ================= GET EMPLOYEE OVERVIEW ================= */

    router.get("/overview", handle(async (req, res, c) => {
        res.json(await getEmployeeOverview({
            User,
            context: c,
            date: req.query.date || today()
        }));
    }));

    /* ================= EXISTING EMPLOYEE SEARCH ================= */

    router.get("/lookup", handle(async (req, res, c) => {
        if (!manager(c)) {
            fail("Employee management permission required.", 403);
        }
        const phone = str(req.query.phone, 20);
        if (!phoneOK(phone)) {
            fail("Enter an exact valid phone number.");
        }
        const w = await User.findOne({
            phone,
            role: "customer"
        }).select(SELECT).lean();
        if (!w) {
            fail("No customer account found for this phone.", 404);
        }
        const own =
            String(w.usedBy || "") === c.companyId &&
            rank(w.subRole) > 0 &&
            w.isActiveForVendor !== false;
        if (own) {
            if (!canManage(c, w)) {
                fail("You cannot edit this employee.", 403);
            }
            return res.json({
                success: true,
                exists: true,
                employee: employeeCard(w, c, today())
            });
        }
        if (w.usedBy || normalizeRole(w.subRole)) {
            fail("This account is not available for onboarding.", 409);
        }
        res.json({
            success: true,
            exists: false,
            employee: {
                _id: String(w._id),
                name: w.name,
                phone: w.phone,
                profilePic: w.profilePic,
                designation: w.designation || "",
                subRole: "executive",
                sick: balance(w, "sick"),
                casual: balance(w, "casual"),
                weekOff: w.weekOff || []
            }
        });
    }));

    /* ================= CREATE EMPLOYEE ACCOUNT ================= */

    router.post("/create", (req, res, next) => upload(
        req,
        res,
        e => e
            ? res.status(400).json({
                success: false,
                message: "Invalid image or file exceeds 8 MB."
            })
        : next()
    ),
    handle(async (req, res, c) => {
        if (!manager(c)) {
            fail("Employee management permission required.", 403);
        }
        confirm(req);
        const b = req.body;
        const name = str(b.name, 120);
        const phone = str(b.phone, 20);
        const password = b.password;
        const designation = str(b.designation, 120);
        const subRole = roleValue(b.subRole, c);
        const email = str(b.email, 200);
        if (
            !name ||
            !designation ||
            !phoneOK(phone) ||
            typeof password !== "string" ||
            password.length < 8 ||
            !password.trim() ||
            Buffer.byteLength(password) > 72
        ) {
            fail("Enter name, designation, phone and a password of at least 8 characters and at most 72 bytes.");
        }
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            fail("Enter a valid email.");
        }
        if (await User.exists({ phone })) {
            fail("Phone already exists. Search and onboard instead.", 409);
        }
        const company = await User.findOne({
            _id: c.companyId,
            role: "company"
        })
        .select("projectData supplyData importData " + "productionData materialData")
        .lean();
        if (!company) {
            fail("Company not found.", 404);
        }
        let key = "";
        try {
            if (req.file) {
                const f = req.file;
                const b = f.buffer;
                const ext =
                    f.mimetype === "image/jpeg" &&
                    b[0] === 255 &&
                    b[1] === 216 &&
                    b[2] === 255
                        ? "jpg"
                        : f.mimetype === "image/png" && b.subarray(0, 8).equals(
                            Buffer.from([137,80,78,71,13,10,26,10])
                        )
                        ? "png"
                        : f.mimetype === "image/webp" &&
                            b.toString("ascii",0,4) === "RIFF" &&
                            b.toString("ascii",8,12) === "WEBP"
                            ? "webp" : "";
                if (!ext) {
                    fail("Choose a valid JPG, PNG or WEBP.");
                }
                key =
                    "uploads/" +
                    Date.now() + "-" +
                    crypto.randomBytes(12).toString("hex") +
                    "." + ext;
                await s3.send(new PutObjectCommand({
                    Bucket: process.env.AWS_BUCKET_NAME,
                    Key: key,
                    Body: b,
                    ContentType: f.mimetype
                }));
            }
            const w = await User.create({
                name,
                phone,
                password: await bcrypt.hash(password, 10),
                email,
                address: str(b.address, 500),
                designation,
                subRole,
                profilePic: key,
                role: "customer",
                createdBy: c.companyId,
                usedBy: c.companyId,
                isActiveForVendor: true,
                ...copyCompany(company, true)
            });
            res.json({
                success: true,
                answer: name + " employee account created.",
                employeeId: String(w._id)
            });
        } catch (e) {
            if (key) {
                await s3.send(new DeleteObjectCommand({
                    Bucket: process.env.AWS_BUCKET_NAME,
                    Key: key
                })).catch(() => {});
            }
            throw e;
        }
    }));

    /* ================= ONBOARD / EDIT ONBOARDING ================= */

    router.put("/onboard/:id", handle(async (req, res, c) => {
        if (!manager(c)) {
            fail("Employee management permission required.", 403);
        }
        confirm(req);
        if (!idOK(req.params.id) || !phoneOK(req.body.phone)) {
            fail("Select a valid employee.");
        }
        const fields = onboardFields(req.body, c);
        const editing = req.body.edit === true;
        await txn(async s => {
            const w = await User.findOne({
                _id: req.params.id,
                phone: req.body.phone,
                role: "customer"
            }).session(s);
            if (!w) {
                fail("Employee not found.", 404);
            }
            if (editing) {
                if (
                    String(w.usedBy) !== c.companyId ||
                    w.isActiveForVendor === false ||
                    !w.subRole ||
                    !canManage(c, w)
                ) {
                    fail("You cannot edit this employee.", 403);
                }
                // Existing project and production data remain unchanged.
            } else {
                if (w.usedBy || normalizeRole(w.subRole)) {
                    fail("Account already onboarded or unavailable.", 409);
                }
                const company = await User.findOne({
                    _id: c.companyId,
                    role: "company"
                }).session(s).lean();
                if (!company) {
                    fail("Company not found.", 404);
                }
                Object.assign(
                    w,
                    copyCompany(company, false),
                    {
                        createdBy: c.companyId,
                        usedBy: c.companyId,
                        isActiveForVendor: true
                    }
                );
            }
            if (
                fields.sickLeave < (w.sickLeaves || []).length ||
                fields.casualLeave < (w.casualLeaves || []).length
            ) {
                fail("Allowance cannot be lower than leave applications already used.", 409);
            }
            Object.assign(w, fields);
            await w.save({ session: s });
        });
        res.json({
            success: true,
            answer: editing
                ? "Employee onboarding settings updated."
                : "Employee onboarded successfully."
        });
    }));

    /* ================= APPLY EMPLOYEE LEAVE ================= */

    router.post("/leave", handle(async (req, res, c) => {
        confirm(req);
        const { employeeId, type, category, start, end } = req.body;
        const reason = str(req.body.reason, 1000);
        if (
            !idOK(employeeId) ||
            !["sick", "casual", "general"].includes(type) ||
            !validDate(start) ||
            !validDate(end) ||
            end < start ||
            days(start, end) > 366 ||
            !reason ||
            (
                type === "general" &&
                !GENERAL.includes(category)
            )
        ) {
            fail("Choose employee, leave type, dates and reason.");
        }
        await txn(async s => {
            const w = await User.findOne({
                ...rosterFilter(c),
                _id: employeeId
            }).session(s);
            if (!w || !canLeave(c, w)) {
                fail("Leave permission required for this employee.", 403);
            }
            const current = leaveList(w.toObject());
            if (current.some(
                l => l.start <= end && start <= l.end
            )) {
                fail("A work-status/leave record overlaps this period.", 409);
            }
            if (type !== "general" && balance(w, type).remaining < 1) {
                fail("Leave allowance exhausted. Choose General Leave if you wish.", 409, "LEAVE_QUOTA_EXHAUSTED");
            }
            if (type === "general") {
                w.generalLeaves.push({
                    startDate: new Date(start),
                    endDate: new Date(end),
                    type: category,
                    reason
                });
            } else {
                w[type + "Leaves"].push({
                    startDate: start,
                    endDate: end,
                    reason
                });
            }
            await w.save({ session: s });
        });
        res.json({
            success: true,
            answer: (
                type === "general"
                    ? category
                    : type === "sick"
                        ? "Sick Leave"
                        : "Casual Leave"
            ) +
                " applied for " +
                days(start, end) +
                " calendar day(s), " +
                start + " to " + end + "."
        });
    }));

    /* ================= EXISTING EMPLOYEE PRIVATE CHAT ================= */

    router.post("/message", handle(async (req, res, c) => {
        confirm(req);
        const { employeeId, requestId } = req.body;
        const message = str(req.body.message, 4000);
        if (
            !idOK(employeeId) ||
            !idOK(requestId) ||
            !message ||
            employeeId === c.userId
        ) {
            fail("Choose an employee and confirm a message.");
        }
        if (!await User.exists({
            ...scope(c),
            _id: employeeId
        })) {
            fail("Employee not in your company.", 404);
        }
        let old = await Message.findById(requestId).lean();
        if (!old) {
            try {
                await Message.create({
                    _id: requestId,
                    senderId: c.userId,
                    receiverId: employeeId,
                    text: message,
                    productId: null,
                    readAt: null
                });
            } catch (e) {
                if (e.code !== 11000) throw e;
                old = await Message.findById(requestId).lean();
                if (!old) throw e;
            }
        }
        if (
            old &&
            (
                String(old.senderId) !== c.userId ||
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
}

module.exports = createCompanyEmployeeRoutes;
module.exports.getEmployeeOverview = getEmployeeOverview;