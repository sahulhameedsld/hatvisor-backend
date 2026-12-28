const express = require("express");
const mongoose = require("mongoose");
const multer = require("multer");
const bcrypt = require("bcrypt");
const crypto = require("crypto");
const { DateTime } = require("luxon");
const { PutObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");
const Attendance = require("../attendanceModle");
const Recruitment = require("./recruitmentModel");
const { confirmRecruitment, getRecruitmentStatus } = require("./recruitmentService");
const { assignAvailableWorker, getAssignmentProjects, verifyAvailableWorker } = require("./assignmentService");
const { verifyProjectLabourQR } = require("./projectLabourQRService");

/* ================= HELPERS ================= */

const fail = (message, status = 400) => {
    throw Object.assign(new Error(message), { status });
};
const idOK = v => typeof v === "string" && /^[a-f0-9]{24}$/i.test(v);
const phoneOK = v => typeof v === "string" && /^\+?\d{10,15}$/.test(v);
const day = () => new Date().toISOString().slice(0, 10);
const time = () =>
    DateTime.now()
        .setZone("Asia/Kolkata")
        .setLocale("en-US")
        .toFormat("hh:mm a");
const text = (v, max) =>
    typeof v === "string"
        ? v.trim().slice(0, max)
        : "";
const money = v => {
    if (
        (typeof v !== "number" && typeof v !== "string") ||
        !String(v).trim() ||
        !Number.isFinite(Number(v)) ||
        Number(v) < 0 ||
        Number(v) > 10000000
    ) {
        fail("Invalid amount.");
    }
    return Math.round(Number(v) * 100) / 100;
};
const hasTime = v => Boolean(v && v !== "--:--");
const assigned = w => ["project", "enterprise"].includes(w.assignType);
const activeProject = w =>
    (w.projectData || []).some(p =>
        (p.projectLabour || []).some(e =>
            String(e.labourId) === String(w._id) &&
            e.inLabour === true
        )
    );
const busyToday = w =>
    w.lastUpdateDate === day() &&
    (w.attendanceStatus === "IN" || w.overtime === true);
const free = (w, companyId) =>
    ["", null, undefined, "removed"].includes(w.assignType) &&
    w.attendanceStatus === "OUT" &&
    w.overtime !== true &&
    !activeProject(w) &&
    (!w.usedBy || String(w.usedBy) === companyId) &&
    !(w.supplyData || []).some(
        s => s.dispatchStatus === "shipped"
    );
const select =
    "_id role name phone jobRole profilePic createdBy usedBy " +
    "isActiveForVendor assignType attendanceStatus overtime " +
    "actualInTime actualOutTime otStartTime otEndTime lastUpdateDate " +
    "amount overtimeAmount startTime endTime currentProjectName " +
    "location projectData.projectLabour projectData.projectName " +
    "supplyData.dispatchStatus";
const card = w => ({
    _id: String(w._id),
    name: w.name || "Labour",
    phone: w.phone,
    jobRole: w.jobRole,
    profilePic: w.profilePic,
    assignType: w.assignType || "",
    projectName: w.currentProjectName || "",
    status: w.lastUpdateDate === day()
        ? w.attendanceStatus : "OUT",
    overtime: w.lastUpdateDate === day() &&
        w.overtime === true,
    actualInTime: w.lastUpdateDate === day()
        ? w.actualInTime : "--:--",
    actualOutTime: w.lastUpdateDate === day()
        ? w.actualOutTime : "--:--",
    otStartTime: w.lastUpdateDate === day()
        ? w.otStartTime : "--:--",
    otEndTime: w.lastUpdateDate === day()
        ? w.otEndTime : "--:--",
    dailyWage: w.amount || "0",
    overtimeAmount: w.overtimeAmount || "0"
});
const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
        files: 2,
        fileSize: 8 * 1024 * 1024,
        fields: 12,
        fieldSize: 2000
    }
}).fields([
    { name: "dp", maxCount: 1 },
    { name: "idCard", maxCount: 1 }
]);
const coords = v => {
    const lat = v?.lat ?? v?.latitude;
    const lng = v?.lng ?? v?.longitude;
    if (
        lat == null || lng == null ||
        String(lat).trim() === "" ||
        String(lng).trim() === ""
    ) return null;
    const a = Number(lat);
    const b = Number(lng);
    return Number.isFinite(a) &&
        Number.isFinite(b) &&
        Math.abs(a) <= 90 &&
        Math.abs(b) <= 180
        ? [a, b] : null;
};
const distance = (a, b) => {
    const r = Math.PI / 180;
    const h =
        Math.sin((b[0] - a[0]) * r / 2) ** 2 +
        Math.cos(a[0] * r) *
        Math.cos(b[0] * r) *
        Math.sin((b[1] - a[1]) * r / 2) ** 2;
    return 6371 * 2 *
        Math.asin(Math.sqrt(Math.min(1, h)));
};
const minutes = v => {
    const m = String(v || "").match(
        /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i
    );
    if (!m || +m[1] < 1 || +m[1] > 12 || +m[2] > 59) {
        fail("Invalid stored attendance time.", 409);
    }
    return (+m[1] % 12) * 60 + +m[2] + (m[3].toUpperCase() === "PM" ? 720 : 0);
};
const validDate = v =>
    typeof v === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(v) &&
    DateTime.fromISO(v).isValid;
const confirm = req => {
    if (req.body?.confirmed !== true && req.body?.confirmed !== "true") {
        fail("Explicit confirmation required.");
    }
};

/* ================= COMPANY LABOUR ROUTES ================= */

module.exports = function createCompanyLabourRoutes({
    User,
    Message,
    verifyToken,
    verifyAgentAccess,
    s3
}) {
    const router = express.Router();
    router.use(
        verifyToken,
        verifyAgentAccess,
        (req, res, next) => {
            const c = req.agentContext;
            if (
                c.role !== "company" &&
                ![
                    "superadmin",
                    "admin",
                    "inventorymanager"
                ].includes(c.subRole)
            ) {
                return res.status(403).json({
                    success: false,
                    message: "Company labour management permission required."
                });
            }
            next();
        }
    );
    const handle = fn => async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            await fn(req, res);
        } catch (e) {
            console.error("AI company labour:", e.name, e.code || "");
            res.status(e.code === 11000 ? 409 : e.status || 500).json({
                success: false,
                message: e.code === 11000
                    ? "Duplicate phone or QR request."
                    : e.status
                        ? e.message
                        : "Labour operation failed."
            });
        }
    };
    const companyId = req => req.agentContext.companyId;
    const rosterFilter = req => ({
        role: "labour",
        isActiveForVendor: true,
        assignType: { $ne: "removed" },
        $or: [
            { usedBy: companyId(req) },
            {
                createdBy: companyId(req),
                usedBy: { $in: ["", null] }
            }
        ]
    });
    const roster = req =>
        User.find(rosterFilter(req))
            .select(select)
            .lean();
    const ownerFilter = req => ({
        role: "labour",
        usedBy: companyId(req),
        isActiveForVendor: true
    });
    const transaction = async fn => {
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

    /* ================= LABOUR COUNTS ================= */

    router.get("/overview", handle(async (req, res) => {
        const rows = await roster(req);
        const workers = rows.filter(w =>
            assigned(w) &&
            String(w.usedBy) === companyId(req)
        );
        const attended = await Attendance.distinct(
            "labourId",
            {
                vendorId: companyId(req),
                date: day()
            }
        );
        const seen = new Set(attended.map(String));
        res.json({
            success: true,
            today: day(),
            total: rows.length,
            assigned: workers.length,
            inCount: workers.filter(w =>
                w.lastUpdateDate === day() && w.attendanceStatus === "IN"
            ).length,
            overtime: workers.filter(w =>
                w.lastUpdateDate === day() && w.overtime === true
            ).length,
            absent: workers.filter(w =>
                !seen.has(String(w._id)) &&
                !(
                    w.lastUpdateDate === day() && hasTime(w.actualInTime)
                )
            ).map(card),
            workers: rows.map(card),
            projects: await getAssignmentProjects({
                User,
                context: req.agentContext
            })
        });
    }));

    /* ================= SEARCH BY PHONE ================= */

    router.get("/lookup", handle(async (req, res) => {
        const phone = text(req.query.phone, 20);
        if (!phoneOK(phone)) {
            fail("Enter an exact valid phone number.");
        }
        const w = await User.findOne({
            phone,
            role: "labour"
        }).select(select).lean();
        if (!w) {
            fail("Labour not found.", 404);
        }
        const own =
            String(w.usedBy || "") === companyId(req) ||
            (
                String(w.createdBy || "") === companyId(req) &&
                !w.usedBy
            );
        if (!own && !free(w, companyId(req))) {
            fail("Labour is not available for assignment.", 409);
        }
        res.json({ success: true, worker: card(w) });
    }));

    /* ================= CREATE NEW LABOUR ================= */

    router.post(
        "/create",
        (req, res, next) =>
            upload(req, res, e =>
                e ? res.status(400).json({
                    success: false,
                    message: "Invalid upload or file exceeds 8 MB."
                }) : next()
            ),
        handle(async (req, res) => {
            confirm(req);
            const name = text(req.body.name, 120);
            const phone = text(req.body.phone, 20);
            const password = req.body.password;
            if (
                !name ||
                !phoneOK(phone) ||
                typeof password !== "string" ||
                !password.trim() ||
                Buffer.byteLength(password) > 72
            ) {
                fail("Enter name, valid phone and password (maximum 72 bytes).");
            }
            if (await User.exists({ phone })) {
                fail("Phone already registered. Search by phone instead.", 409);
            }
            const keys = [];
            const save = async file => {
                if (!file) return "";
                const b = file.buffer;
                const ext =
                    b[0] === 255 &&
                    b[1] === 216 &&
                    b[2] === 255 &&
                    file.mimetype === "image/jpeg"
                        ? "jpg"
                        : b.subarray(0, 8).equals(
                            Buffer.from([
                                137,80,78,71,13,10,26,10
                            ])
                        ) && file.mimetype === "image/png"
                            ? "png"
                            : b.toString("ascii", 0, 4) === "RIFF" &&
                              b.toString("ascii", 8, 12) === "WEBP" &&
                              file.mimetype === "image/webp"
                                ? "webp" : "";
                if (!ext) {
                    fail("Choose JPG, PNG or WEBP images.");
                }
                const key =
                    "uploads/" + Date.now() + "-" +
                    crypto.randomInt(1000000000000) +
                    "." + ext;
                await s3.send(new PutObjectCommand({
                    Bucket: process.env.AWS_BUCKET_NAME,
                    Key: key,
                    Body: b,
                    ContentType: file.mimetype
                }));
                keys.push(key);
                return key;
            };
            let w;
            try {
                const profilePic = await save(
                    req.files?.dp?.[0]
                );
                const idProof = await save(
                    req.files?.idCard?.[0]
                );
                w = await User.create({
                    name,
                    phone,
                    password: await bcrypt.hash(password, 10),
                    role: "labour",
                    createdBy: companyId(req),
                    usedBy: "",
                    jobRole: text(req.body.jobRole, 80),
                    address: text(req.body.address, 300),
                    profilePic,
                    idProof,
                    assignType: "",
                    paymentType: "Day",
                    amount: "0",
                    overtimeAmount: "0",
                    attendanceStatus: "OUT",
                    overtime: false,
                    isActiveForVendor: true
                });
            } catch (e) {
                await Promise.allSettled(
                    keys.map(Key =>
                        s3.send(new DeleteObjectCommand({
                            Bucket: process.env.AWS_BUCKET_NAME,
                            Key
                        }))
                    )
                );
                throw e;
            }
            res.json({
                success: true,
                worker: card(w),
                answer: name + " created successfully."
            });
        })
    );

    /* ================= OWN LABOUR PUBLIC POOL ================= */

    const nearby = async (req, input) => {
        const cid = companyId(req);
        const c = await User.findOne({
            _id: cid,
            role: "company"
        }).select("companyLocation projectData").lean();
        if (!c) {
            fail("Company not found.", 404);
        }
        let origin;
        if (input.target === "enterprise") {
            origin = coords(c.companyLocation);
        } else if (input.target === "project") {
            const projects = await getAssignmentProjects({
                User,
                context: req.agentContext
            });
            if (!projects.some(
                p => p.projectId === input.projectId
            )) {
                fail("Select an accessible project.", 403);
            }
            const p = c.projectData.find(p =>
                String(p.projectId || p._id) === input.projectId
            );
            origin = coords(p?.propertyDetails?.location);
        } else {
            fail("Choose Project or Enterprise.");
        }
        if (!origin) {
            fail("Set the company or project location in its Info page first.");
        }
        const radius = Number(input.radius || 100);
        if (![5, 10, 25, 50, 100].includes(radius)) {
            fail("Invalid radius.");
        }
        const rows = await roster(req);
        const pool = rows.filter(w => free(w, cid));
        const matches = pool.flatMap(w => {
            const point = coords(w.location);
            if (!point) return [];
            const km = distance(origin, point);
            return km <= radius
                ? [{
                    ...card(w),
                    distance: Number(km.toFixed(2))
                }]
                : [];
        }).sort((a, b) => a.distance - b.distance);
        return {
            total: rows.length,
            poolCount: pool.length,
            radius,
            withoutLocation: pool.filter(
                w => !coords(w.location)
            ).length,
            workers: matches
        };
    };
    router.get("/available", handle(async (req, res) => {
        res.json({
            success: true,
            ...await nearby(req, req.query)
        });
    }));

    /* ================= SEND HIRING MESSAGES ================= */

    router.post("/recruit", handle(async (req, res) => {
        confirm(req);
        const ids = req.body.ids;
        if (
            !Array.isArray(ids) ||
            !ids.length ||
            ids.length > 50 ||
            ids.some(id => !idOK(id))
        ) {
            fail("Select 1–50 workers.");
        }
        const list = await nearby(req, req.body);
        const chosen = list.workers.filter(
            w => ids.includes(w._id)
        );
        if (chosen.length !== new Set(ids).size) {
            fail("Availability changed. Search again.", 409);
        }
        const c = req.agentContext;
        const r = await Recruitment.create({
            companyId: c.companyId,
            companyName: c.companyName,
            createdBy: c.userId,
            createdByName: c.userName,
            jobRole: "ALL",
            radius: list.radius,
            totalMatched: list.workers.length,
            status: "awaiting_confirmation",
            confirmationExpiresAt: new Date(Date.now() + 600000),
            labours: chosen.map(w => ({
                labourId: w._id,
                name: w.name,
                jobRole: w.jobRole || "Unspecified",
                distance: w.distance
            }))
        });
        res.json(await confirmRecruitment({
            User,
            Message,
            context: c,
            recruitmentId: String(r._id)
        }));
    }));
    router.get("/recruit/:id", handle(async (req, res) => {
        res.json(await getRecruitmentStatus({
            User,
            context: req.agentContext,
            recruitmentId: req.params.id
        }));
    }));

    /* ================= DIRECT ASSIGNMENT ================= */

    const selectDirect = async ({ context, labourId, session, body }) => {
        if (!idOK(labourId) || !phoneOK(body.phone)) {
            fail("Confirm the worker phone number.");
        }
        const w = await User.findOne({
            _id: labourId,
            role: "labour",
            phone: body.phone
        }).session(session);
        if (!w || !free(w, context.companyId)) {
            fail("Worker no longer available. Release any active assignment first.", 409);
        }
        if (await Attendance.exists({
            labourId: w._id,
            date: day()
        }).session(session)) {
            fail("Already has an attendance record today. Assign on the next day.", 409);
        }
        return w;
    };
    router.post("/assign", handle(async (req, res) => {
        confirm(req);
        const body = req.body;
        if (body.recruitmentId) {
            const w = await User.findOne({
                _id: body.labourId,
                role: "labour"
            }).select(select).lean();
            if (!w || !free(w, companyId(req))) {
                fail("Worker no longer available.", 409);
            }
            res.json(await assignAvailableWorker({
                User,
                context: req.agentContext,
                body,
                selectWorker: async args => {
                    const worker = await verifyAvailableWorker(args);
                    if (
                        !free(worker, args.context.companyId) ||
                        await Attendance.exists({
                            labourId: worker._id,
                            date: day()
                        }).session(args.session)
                    ) {
                        fail("Worker no longer eligible or already attended today.", 409);
                    }
                    return worker;
                }
            }));
        } else {
            res.json(await assignAvailableWorker({
                User,
                context: req.agentContext,
                body,
                selectWorker: args =>
                    selectDirect({ ...args, body })
            }));
        }
    }));

    /* ================= REMOVE WITHOUT DELETING ACCOUNT ================= */

    router.post("/remove", handle(async (req, res) => {
        confirm(req);
        if (!idOK(req.body.labourId) || !phoneOK(req.body.phone)) {
            fail("Confirm worker phone.");
        }
        await transaction(async s => {
            const w = await User.findOne({
                ...rosterFilter(req),
                _id: req.body.labourId,
                phone: req.body.phone
            }).session(s);
            if (!w) {
                fail("Worker not in your company list.", 404);
            }
            if (busyToday(w) || activeProject(w)) {
                fail("Complete attendance and release project assignment first.", 409);
            }
            if ((w.supplyData || []).some(
                v => v.dispatchStatus === "shipped"
            )) {
                fail("Worker has an active shipment.", 409);
            }
            w.usedBy = "";
            w.assignType = "removed";
            w.currentProjectName = "";
            await w.save({ session: s });
        });
        res.json({
            success: true,
            answer: "Removed from your company list. Labour account and payment records retained."
        });
    }));

    /* ================= ATTENDANCE & OT ================= */

    const attendance = async (req, body, qr) => {
        if (!["IN", "OUT", "OT_START", "OT_STOP"].includes(
            body.action
        )) {
            fail("Choose attendance action.");
        }
        return transaction(async s => {
            const filter = qr
                ? { _id: qr.labourId }
                : {
                    _id: body.labourId,
                    phone: body.phone
                };
            const w = await User.findOne({
                ...ownerFilter(req),
                ...filter
            }).session(s);
            if (!w || !assigned(w)) {
                fail("Assign this labour before attendance.", 409);
            }
            if (w.assignType === "project" || activeProject(w)) {
                fail("Use Project Dashboard attendance for this worker.", 409);
            }
            const today = day();
            const now = time();
            const action = body.action;
            const qrModel = mongoose.models.LabourQRScan;
            if (qr) {
                if (!qrModel || qr.exp <= Date.now() / 1000) {
                    fail("QR expired. Scan a fresh QR.", 409);
                }
                if (
                    await qrModel.exists({
                        _id: qr.jti
                    }).session(s) ||
                    await qrModel.exists({
                        labourId: w._id,
                        scannedAt: {
                            $gte: new Date(Date.now() - 60000)
                        }
                    }).session(s)
                ) {
                    fail("QR already used or scanned recently.", 409);
                }
            }
            const old = await Attendance.findOne({
                labourId: w._id,
                date: today
            }).session(s);
            if (old && old.vendorId !== companyId(req)) {
                fail("Attendance belongs to another company.", 409);
            }
            if (w.lastUpdateDate !== today) {
                if (old) {
                    fail("Existing attendance requires manual review.", 409);
                }
                w.attendanceStatus = "OUT";
                w.overtime = false;
                w.actualInTime = "--:--";
                w.actualOutTime = "--:--";
                w.otStartTime = "--:--";
                w.otEndTime = "--:--";
            }
            const wage = money(w.amount || 0);
            const rate = money(w.overtimeAmount || 0);
            if (action === "IN") {
                if (old || w.overtime || hasTime(w.actualInTime) || w.attendanceStatus === "IN") {
                    fail("IN already recorded today.", 409);
                }
                w.attendanceStatus = "IN";
                w.actualInTime = now;
                w.actualOutTime = w.endTime || "06:00 PM";
                w.otStartTime = "--:--";
                w.otEndTime = "--:--";
                await Attendance.create([{
                    labourId: w._id,
                    vendorId: companyId(req),
                    date: today,
                    dailyWage: wage,
                    otPay: 0,
                    totalPay: wage
                }], { session: s });
            } else {
                if (!old || !hasTime(w.actualInTime)) {
                    fail("Register IN before OUT or overtime.", 409);
                }
                if (action === "OUT") {
                    if (w.overtime || w.attendanceStatus !== "IN") {
                        fail("Labour is not ready for OUT.", 409);
                    }
                    w.attendanceStatus = "OUT";
                    w.actualOutTime = now;
                } else if (action === "OT_START") {
                    if (w.overtime || hasTime(w.otStartTime) || hasTime(w.otEndTime)) {
                        fail("OT already started or completed today.", 409);
                    }
                    w.overtime = true;
                    w.attendanceStatus = "OUT";
                    w.actualOutTime = now;
                    w.otStartTime = now;
                    w.otEndTime = "--:--";
                } else {
                    if (!w.overtime) {
                        fail("Overtime is not active.", 409);
                    }
                    const hours = Math.max(
                        0,
                        Math.floor(
                            (minutes(now) -
                                minutes(w.otStartTime)) / 60
                        )
                    );
                    old.otPay = money(hours * rate);
                    old.totalPay = money(old.dailyWage || 0) + old.otPay;
                    await old.save({ session: s });
                    w.overtime = false;
                    w.otEndTime = now;
                    w.attendanceStatus = "IN";
                    w.actualInTime = now;
                }
            }
            w.lastUpdateDate = today;
            await w.save({ session: s });
            if (qr) {
                await qrModel.create([{
                    _id: qr.jti,
                    labourId: w._id,
                    operatorId: req.agentContext.userId,
                    vendorId: companyId(req),
                    projectId: "",
                    action,
                    date: today,
                    time: now,
                    scannedAt: new Date(),
                    expiresAt: new Date(Date.now() + 172800000)
                }], { session: s });
            }
            return {
                success: true,
                action,
                time: now,
                date: today,
                labour: card(w),
                message: w.name + " " + action + " saved at " + now,
                answer: w.name + " " + action + " saved at " + now
            };
        });
    };

    /* ================= MANUAL ATTENDANCE ================= */

    router.post("/attendance", handle(async (req, res) => {
        confirm(req);
        if (!idOK(req.body.labourId) || !phoneOK(req.body.phone)) {
            fail("Confirm worker phone.");
        }
        res.json(await attendance(req, req.body, null));
    }));

    /* ================= QR ATTENDANCE ================= */

    router.post("/scan", handle(async (req, res) => {
        confirm(req);
        if (!["IN", "OUT", "OT_START", "OT_STOP"].includes(
            req.body.action
        )) {
            fail("Choose attendance action.");
        }
        const qr = verifyProjectLabourQR(
            req.body.qrData,
            null
        );
        const w = await User.findById(
            qr.labourId
        ).select(select).lean();
        if (!w || w.role !== "labour") {
            fail("Labour not found.", 404);
        }
        if (!assigned(w) || String(w.usedBy || "") !== companyId(req)) {
            if (
                req.body.action === "IN" &&
                free(w, companyId(req))
            ) {
                return res.json({
                    success: false,
                    needsAssignment: true,
                    worker: card(w),
                    message: "Unassigned labour. Close scanner and confirm assignment first."
                });
            }
            fail("Labour is not assigned to your company.", 403);
        }
        res.json(await attendance(req, req.body, qr));
    }));

    /* ================= STOP ALL OVERTIME ================= */

    router.post("/stop-all-ot", handle(async (req, res) => {
        confirm(req);
        const ids = req.body.ids;
        if (
            !Array.isArray(ids) ||
            !ids.length ||
            ids.length > 200 ||
            ids.some(id => !idOK(id))
        ) {
            fail("Select up to 200 workers.");
        }
        const rows = await User.find({
            ...ownerFilter(req),
            _id: { $in: ids },
            assignType: "enterprise",
            overtime: true,
            lastUpdateDate: day()
        }).select("_id phone name").lean();
        const results = [];
        for (const id of new Set(ids)) {
            const w = rows.find(v => String(v._id) === id);
            if (!w) {
                results.push({
                    id,
                    success: false,
                    message: "Not active enterprise OT."
                });
                continue;
            }
            try {
                results.push({
                    id,
                    ...await attendance(req, {
                        action: "OT_STOP",
                        labourId: id,
                        phone: w.phone
                    }, null)
                });
            } catch (e) {
                results.push({
                    id,
                    success: false,
                    message: e.status
                        ? e.message : "Unable to stop OT."
                });
            }
        }
        res.json({
            success: true,
            results,
            answer:
                results.filter(r => r.success).length +
                " overtime stopped; " +
                results.filter(r => !r.success).length +
                " not changed."
        });
    }));

    /* ================= PAYMENT REPORT ================= */

    router.get("/payments", handle(async (req, res) => {
        const { start, end, phone } = req.query;
        if (
            !validDate(start) ||
            !validDate(end) ||
            start > end ||
            end > day() ||
            DateTime.fromISO(end)
                .diff(DateTime.fromISO(start), "days")
                .days > 366
        ) {
            fail("Choose a valid date range (up to 366 days).");
        }
        const filter = {
            vendorId: companyId(req),
            date: {
                $gte: start,
                $lte: end
            }
        };
        if (phone) {
            if (!phoneOK(phone)) {
                fail("Enter an exact valid phone.");
            }
            const w = await User.findOne({
                phone,
                role: "labour"
            }).select("_id").lean();
            if (!w) {
                return res.json({
                    success: true,
                    rows: []
                });
            }
            filter.labourId = w._id;
        }
        const records = await Attendance.find(filter)
            .sort({ date: -1, _id: 1 })
            .limit(2001)
            .lean();
        if (records.length > 2000) {
            fail("Too many records. Shorten the date range.");
        }
        const people = await User.find({
            _id: {
                $in: records.map(r => r.labourId)
            },
            role: "labour"
        }).select("_id name phone").lean();
        const map = new Map(
            people.map(p => [String(p._id), p])
        );
        res.json({
            success: true,
            rows: records.map(r => ({
                _id: String(r._id),
                labourId: String(r.labourId),
                date: r.date,
                name: map.get(
                    String(r.labourId)
                )?.name || "Former labour",
                phone: map.get(
                    String(r.labourId)
                )?.phone || "",
                dailyWage: Number(r.dailyWage || 0),
                otPay: Number(r.otPay || 0),
                totalPay: Number(r.totalPay || 0)
            }))
        });
    }));

    /* ================= PAYMENT EDIT ================= */

    router.patch("/payments", handle(async (req, res) => {
        confirm(req);
        const updates = req.body.updates;
        if (
            !Array.isArray(updates) ||
            !updates.length ||
            updates.length > 200 ||
            updates.some(u => !idOK(u.id)) ||
            new Set(updates.map(u => u.id)).size !== updates.length
        ) {
            fail("Select up to 200 payment records.");
        }
        await transaction(async s => {
            for (const u of updates) {
                const dailyWage = money(u.dailyWage);
                const otPay = money(u.otPay);
                const row = await Attendance.findOne({
                    _id: u.id,
                    vendorId: companyId(req)
                }).session(s);
                if (
                    !row ||
                    Number(row.dailyWage || 0) !== u.oldWage ||
                    Number(row.otPay || 0) !== u.oldOT
                ) {
                    fail("Payment changed. Refresh the report.", 409);
                }
                row.dailyWage = dailyWage;
                row.otPay = otPay;
                row.totalPay = money(dailyWage + otPay);
                await row.save({ session: s });
            }
        });
        res.json({
            success: true,
            answer: updates.length + " payment records updated."
        });
    }));
    return router;
};