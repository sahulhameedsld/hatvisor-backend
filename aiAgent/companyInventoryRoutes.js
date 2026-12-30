const express = require("express");
const mongoose = require("mongoose");
const Notification = require("../models/Notification");
const { listProjects } = require("./projectService");

/* ================= HELPERS ================= */

const fail = (message, status = 400) => {
    throw Object.assign(new Error(message), { status });
};
const str = (v, n = 200) => typeof v === "string" ? v.trim().slice(0, n) : "";
const sid = v => String(v || "");
const eq = (a, b) => sid(a) === sid(b);
const oid = v => {
    if (!/^[a-f0-9]{24}$/i.test(sid(v))) {
        fail("Invalid record ID.");
    }
    return new mongoose.Types.ObjectId(sid(v));
};
const unique = a => [...new Set(a.filter(Boolean).map(sid))];
const norm = v => str(v, 200).toLowerCase();
const match = (value, q) => !q || norm(value).includes(norm(q));

/* ================= INDIA DATE ================= */

const localDay = v => {
    if (!v) return "";
    const d = new Date(v);
    if (!Number.isFinite(d.getTime())) return "";
    const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
    }).formatToParts(d);
    const pick = t => parts.find(p => p.type === t)?.value;
    return pick("year") + "-" + pick("month") + "-" + pick("day");
};
const dateParam = v => {
    if (!v) return "";
    if (
        typeof v !== "string" ||
        !/^\d{4}-\d{2}-\d{2}$/.test(v) ||
        !Number.isFinite(Date.parse(v)) ||
        new Date(v).toISOString().slice(0, 10) !== v
    ) {
        fail("Enter a valid date (YYYY-MM-DD).");
    }
    return v;
};
const city = v =>
    typeof v === "string"
        ? v
        : str(v?.city) || "Tracking off";
const ownerName = u => u.companyName || u.name || "Company";
const projectId = p => p.projectId || p._id;
const ownProject = (p, id) => eq(projectId(p), id) && eq(p._id, id);
const stockField = section =>
    section === "production"
        ? "productionData"
        : section === "material"
            ? "materialData"
            : fail("Choose the stock category.");
const companyScope = id => ({
    $or: [
        {
            _id: id,
            role: "company"
        },
        {
            usedBy: sid(id),
            role: "customer",
            isActiveForVendor: { $ne: false }
        }
    ]
});
const projectScope = id => ({
    role: { $ne: "labour" },
    "projectData.projectId": id
});
const owner = (User, c, session = null) =>
    User.findOne({
        _id: c.companyId,
        role: "company"
    })
    .select("name companyName companyLogo profilePic companyLocation location productionData materialData supplyData importData projectData")
    .session(session)
    .lean();

/* ================= PERMISSIONS ================= */

const writeAccess = c => {
    if (
        c.role !== "company" &&
        !["superadmin", "admin", "inventorymanager"].includes(c.subRole)
    ) {
        fail("Only the company owner, admin or inventory manager can change inventory.", 403);
    }
};
const confirmed = b => {
    if (b?.confirmed !== true) {
        fail("Review and confirm first.");
    }
};

/* ================= TRANSACTION ================= */

async function tx(fn) {
    const s = await mongoose.startSession();
    try {
        let r;
        await s.withTransaction(async () => {
            r = await fn(s);
        });
        return r;
    } finally {
        await s.endSession();
    }
}

/* ================= STOCK LIST ================= */

function stockList(company) {
    return ["material", "production"]
    .flatMap(section =>
        (company[stockField(section)] || []).map(x => ({
            id: sid(x._id),
            section,
            name: x.productName || "",
            availableQty: Number(x.qty),
            images: x.images || []
        }))
    )
    .filter(x =>
        x.name &&
        Number.isFinite(x.availableQty)
    );
}

/* ================= PROJECT OWNER ================= */

async function canonicalProject(User, pid, session = null) {
    const u = await User.findOne({
        role: "company",
        "projectData._id": pid
    })
    .select("_id companyName name projectData")
    .session(session)
    .lean();
    const p = u?.projectData?.find(x => ownProject(x, pid));
    if (!p) {
        fail("Project owner record not found.", 404);
    }
    return { u, p };
}

/* ================= NOTIFICATION RECIPIENTS ================= */

async function recipientIds(User, companyIds, session = null) {
    const ids = unique(companyIds);
    if (!ids.length) return [];
    const employees = await User.find({
        role: "customer",
        usedBy: { $in: ids },
        isActiveForVendor: { $ne: false }
    })
    .select("_id subRole")
    .session(session)
    .lean();
    return unique([
        ...ids,
        ...employees.filter(x =>
            [
                "superadmin",
                "admin",
                "inventorymanager",
                "projectmanager"
            ].includes(
                sid(x.subRole).toLowerCase().replace(/\s/g, "")
            )
        ).map(x => x._id)
    ]);
}

/* ================= CREATE NOTIFICATION ================= */

async function notice(User, { companyIds, sender, type, title, message, pid = "", session = null }) {
    const ids = await recipientIds(
        User,
        companyIds,
        session
    );
    if (!ids.length) return;
    await Notification.create([{
        recipients: ids.map(userId => ({
            userId,
            isRead: false
        })),
        senderId: sender._id,
        senderName: ownerName(sender),
        senderPic: sender.companyLogo || sender.profilePic || "",
        type,
        title,
        message,
        projectId: sid(pid)
    }], { session });
}

/* ================= MANUAL DELIVERY NOTIFICATION ================= */

async function notifyManualDelivery(User, itemId, previousStatus) {
    if (previousStatus === "delivered") return;
    const u = await User.findOne({
        role: "company",
        supplyData: {
            $elemMatch: {
                _id: itemId,
                dispatchStatus: "delivered"
            }
        }
    })
    .select("_id name companyName companyLogo supplyData")
    .lean();
    const x = u?.supplyData?.find(y => eq(y._id, itemId));
    if (!x) return;
    const target = x.toDetails?.id;
    let recipient = await User.findOne({
        _id: target,
        role: "company"
    })
    .select("_id")
    .lean();
    let pid = "";
    if (!recipient && target) {
        try {
            const r = await canonicalProject(User, target);
            recipient = r.u;
            pid = target;
        } catch (_) {
            // Legacy unmatched destination.
        }
    }
    await notice(User, {
        companyIds: [u._id, recipient?._id],
        sender: u,
        type: "material_delivered",
        title: "Material Delivered",
        message:
            x.materialName + " (" + x.qty + ") delivered to " +
            (x.toDetails?.companyName || "destination") + ".",
        pid
    });
}

/* ================= MANUAL REORDER NOTIFICATION ================= */

async function notifyManualReorder(User, pid, stockId, session = null) {
    const supplier = await User.findOne({
        role: "company",
        supplyData: {
            $elemMatch: {
                _id: stockId,
                "toDetails.id": pid,
                dispatchStatus: "delivered"
            }
        }
    })
    .select("_id supplyData")
    .session(session)
    .lean();
    if (!supplier) return;
    const { u, p } = await canonicalProject(User, pid, session);
    const st = p.materialStock?.find(x =>
        eq(x._id, stockId) && x.reOrder === true
    );
    if (
        !st ||
        !(supplier.supplyData || []).some(x =>
            eq(x._id, stockId) &&
            eq(x.materialId, st.materialId)
        )
    ) {
        return;
    }
    await notice(User, {
        companyIds: [supplier._id],
        sender: u,
        type: "material_reorder",
        title: "Material Reorder Request",
        message:
            st.materialName +
            " reorder requested for " +
            p.projectName + ".",
        pid,
        session
    });
}

/* ================= PENDING REORDERS ================= */

async function reorders(User, company, session = null) {
    const delivered = (company.supplyData || []).filter(x =>
        x.dispatchStatus === "delivered" &&
        x.materialId &&
        x.toDetails?.id
    );
    const ids = delivered.map(x => x._id);
    if (!ids.length) return [];
    const list = stockList(company);
    const docs = await User.find({
        role: "company",
        "projectData.materialStock": {
            $elemMatch: {
                _id: { $in: ids },
                reOrder: true
            }
        }
    })
    .select("_id projectData")
    .session(session)
    .lean();
    const out = [];
    for (const u of docs) {
        for (const p of u.projectData || []) {
            if (!ownProject(p, projectId(p))) continue;
            for (const st of p.materialStock || []) {
                if (!st.reOrder) continue;
                const old = delivered.find(x =>
                    eq(x._id, st._id) &&
                    eq(x.toDetails.id, projectId(p)) &&
                    eq(x.materialId, st.materialId)
                );
                if (
                    !old ||
                    out.some(x => eq(x.id, st._id))
                ) {
                    continue;
                }
                const product = list.find(x =>
                    eq(x.id, st.materialId)
                );
                out.push({
                    id: sid(st._id),
                    materialId: sid(st.materialId),
                    section: product?.section || "",
                    materialName: st.materialName,
                    qty: st.qty,
                    note: st.note || "",
                    images: st.images || [],
                    projectId: sid(projectId(p)),
                    projectName: p.projectName,
                    location: city(p.propertyDetails?.location),
                    requestedAt: st.reorderRequestedAt || null,
                    availableQty: product?.availableQty ?? null
                });
            }
        }
    }
    return out;
}

/* ================= INVENTORY OVERVIEW ================= */

async function overview(User, c) {
    const company = await owner(User, c);
    if (!company) fail("Company not found.", 404);
    const projectRows = await listProjects({
        User,
        context: c
    });
    const allowed = new Set(
        projectRows.projects.map(x => sid(x.projectId))
    );
    const projects = (company.projectData || [])
        .filter(p =>
            allowed.has(sid(projectId(p))) &&
            p.inProject === true &&
            p.status !== "completed"
        )
        .map(p => ({
            id: sid(projectId(p)),
            name: p.projectName,
            location: city(p.propertyDetails?.location)
        }));
    const imports = company.importData || [];
    const supplies = company.supplyData || [];
    const otherIds = unique([
        ...imports.map(x => x.fromDetails?.id),
        ...supplies.map(x => x.toDetails?.id)
    ]);
    const others = await User.find({
        _id: {
            $in: otherIds.filter(x =>
                /^[a-f0-9]{24}$/i.test(x)
            )
        }
    })
    .select("_id role usedBy companyName supplyData importData")
    .lean();
    const parentIds = unique(
        others
            .filter(x => x.role === "customer")
            .map(x => x.usedBy)
    ).filter(x => /^[a-f0-9]{24}$/i.test(x));
    const parents = await User.find({
        _id: { $in: parentIds },
        role: "company"
    })
    .select("_id supplyData importData")
    .lean();
    const all = [...others, ...parents];
    const drivers = await User.find({
        _id: {
            $in: unique(
                [...imports, ...supplies]
                    .filter(x => x.dispatchStatus === "shipped")
                    .map(x => x.driverDetails?._id)
            )
        },
        role: "labour"
    })
    .select("_id location")
    .lean();
    const card = (x, direction) => {
        const incoming = direction === "import";
        const other = incoming
            ? x.fromDetails
            : x.toDetails;
        let counterpart = all.find(u =>
            eq(u._id, other?.id)
        );
        if (counterpart?.role === "customer") {
            counterpart =
                all.find(u =>
                    eq(u._id, counterpart.usedBy)
                ) || counterpart;
        }
        const peer = (
            incoming
                ? counterpart?.supplyData
                : counterpart?.importData
        )?.find(y => eq(y._id, x._id));
        const shippedAt =
            x.suppliedDate ||
            (
                incoming
                    ? peer?.suppliedDate ||
                        (
                            x.dispatchStatus === "shipped"
                                ? x.importDate
                                : null
                        )
                    : null
            );
        const deliveredAt =
            x.deliveredAt ||
            (
                x.dispatchStatus === "delivered"
                    ? (
                        incoming
                            ? x.importDate
                            : peer?.deliveredAt ||
                              (
                                peer?.dispatchStatus === "delivered"
                                    ? peer.importDate
                                    : null
                              )
                    )
                    : null
            );
        const driver = x.driverDetails || {};
        const live = drivers.find(u =>
            eq(u._id, driver._id)
        );
        return {
            id: sid(x._id),
            direction,
            materialName: x.materialName || "",
            qty: x.qty,
            images: x.images || [],
            party: other?.companyName || "",
            destinationId: sid(other?.id),
            location: other?.location || "",
            status: x.dispatchStatus || "unknown",
            shippedAt: shippedAt || null,
            deliveredAt: deliveredAt || null,
            reorderOf: sid(x.reorderOf),
            driver: {
                name: driver.name || "",
                phone: driver.phone || "",
                dp: driver.dp || "",
                location: live
                    ? city(live.location)
                    : driver.location || "Tracking off",
                latestStored: Boolean(live)
            }
        };
    };
    return {
        success: true,
        imports: imports.map(x => card(x, "import")),
        supplies: supplies.map(x => card(x, "supply")),
        reorders: await reorders(User, company),
        products: stockList(company),
        projects,
        canWrite:
            c.role === "company" ||
            ["superadmin", "admin", "inventorymanager"]
                .includes(c.subRole),
        today: localDay(new Date())
    };
}

/* ================= SEARCH AND DATE FILTER ================= */

function filterRows(report, p) {
    let rows =
        p.section === "import"
            ? report.imports
            : p.section === "delivered"
                ? report.supplies.filter(x =>
                    x.status === "delivered"
                )
                : report.supplies;
    if (p.section === "reorder") {
        return report.reorders.filter(x =>
            match(x.materialName, p.productName) &&
            match(x.projectName, p.party)
        );
    }
    return rows.filter(x =>
        match(x.materialName, p.productName) &&
        match(x.party, p.party) &&
        (
            !p.status ||
            x.status === p.status ||
            p.status === "shipped" &&
                ["shipped", "delivered"].includes(x.status)
        ) &&
        (
            !(p.start || p.end) ||
            (() => {
                const dates =
                    p.status === "shipped"
                        ? [x.shippedAt]
                        : p.status === "delivered" ||
                          p.section === "delivered"
                            ? [x.deliveredAt]
                            : [x.shippedAt, x.deliveredAt];
                return dates.some(v => {
                    const d = localDay(v);
                    return d &&
                        (!p.start || d >= p.start) &&
                        (!p.end || d <= p.end);
                });
            })()
        )
    );
}

/* ================= AI PARAMS ================= */

function inventoryParams(p = {}) {
    const operation = [
        "overview",
        "status",
        "create",
        "deliver",
        "reorder",
        "reorder_status",
        "count"
    ].includes(p.operation)
        ? p.operation
        : "overview";
    const section =
        operation === "create" ||
        operation === "deliver"
            ? "supply"
            : ["reorder", "reorder_status"].includes(operation)
                ? "reorder"
                : ["import", "supply", "reorder", "delivered"]
                    .includes(p.section)
                    ? p.section
                    : "supply";
    let start = dateParam(p.start || p.date);
    let end = dateParam(p.end || p.date);
    if (p.today === true) {
        start = end = localDay(new Date());
    }
    if (start && end && start > end) {
        fail("Start date must be before end date.");
    }
    return {
        operation,
        section,
        start,
        end,
        productName: str(p.productName || p.query),
        party: str(p.party || p.projectName || p.companyName),
        status: ["shipped", "delivered"].includes(p.status)
            ? p.status
            : "",
        qty: String(p.qty ?? "").slice(0, 24),
        destinationType:
            p.destinationType === "company" || p.companyPhone
                ? "company"
                : "project",
        companyPhone: str(p.companyPhone, 24),
        driverPhone: str(p.driverPhone, 24),
        selfDelivery: p.selfDelivery === true
    };
}

/* ================= AI INVENTORY ACTION ================= */

async function prepareInventoryAction({ User, context, params }) {
    const p = inventoryParams(params);
    const report = await overview(User, context);
    const rows = filterRows(report, p);
    let answer;
    if (p.operation === "create") {
        answer = "Select the exact product, quantity, destination and driver or Self Delivery. Review before confirming.";
    } else if (p.operation === "deliver") {
        answer = "Select the shipment and confirm delivery.";
    } else if (p.section === "reorder") {
        const linked = report.supplies.filter(x =>
            x.reorderOf &&
            match(x.materialName, p.productName) &&
            match(x.party, p.party)
        );
        answer = rows.length + " pending reorder request(s).";
        if (p.operation === "reorder_status") {
            answer +=
                "\n" +
                linked.length +
                " linked reorder shipment(s): " +
                linked.slice(0, 10).map(x =>
                    x.materialName + " — " +
                    x.party + " — " +
                    x.status + " — " +
                    (localDay(x.shippedAt) || "Date unknown")
                ).join("; ") +
                ". Historic shipments without a reorder link cannot be verified as reorders.";
        }
    } else {
        answer = rows.length
            ? rows.length +
              " matching " +
              p.section +
              " record(s).\n" +
              rows.slice(0, 12).map(x =>
                  x.materialName +
                  " (" + x.qty + ") — " +
                  x.party + " — " +
                  x.status +
                  " | Shipped: " +
                  (localDay(x.shippedAt) || "Not recorded") +
                  " | Delivered: " +
                  (localDay(x.deliveredAt) || "Not recorded") +
                  (
                      x.driver.name
                          ? " | Driver: " +
                            x.driver.name + ", " +
                            x.driver.location
                          : " | Self Delivery / no assigned driver"
                  )
              ).join("\n")
            : "No matching records found.";
        if (p.operation === "count" && rows.length) {
            const totals = new Map();
            for (const x of rows) {
                if (Number.isFinite(Number(x.qty))) {
                    totals.set(
                        x.materialName,
                        (totals.get(x.materialName) || 0) +
                        Number(x.qty)
                    );
                }
            }
            answer +=
                "\nQuantity by product: " +
                [...totals].slice(0, 12).map(([name, qty]) =>
                    name + ": " + qty
                ).join("; ");
        }
        if (rows.length > 12) {
            answer += "\nMore records in Inventory.";
        }
    }
    return {
        success: true,
        action: "COMPANY_DASHBOARD",
        status: "company_inventory_workflow",
        answer,
        data: p
    };
}

/* ================= DRIVER / COMPANY SEARCH ================= */

async function lookup(User, c, kind, phone, session = null) {
    const number = str(phone, 24)
        .replace(/[\s()-]/g, "");
    if (!/^\+?\d{7,15}$/.test(number)) {
        fail("Enter a complete registered phone number.");
    }
    const variants = unique([
        number,
        number.startsWith("+")
            ? number.slice(1)
            : "+" + number,
        /^\d{10}$/.test(number)
            ? "+91" + number
            : "",
        /^\+91\d{10}$/.test(number)
            ? number.slice(3)
            : ""
    ]);
    const q = kind === "driver"
        ? {
            role: "labour",
            jobRole: /^driver$/i,
            phone: { $in: variants }
        }
        : {
            role: "company",
            _id: { $ne: c.companyId },
            $or: [
                { phone: { $in: variants } },
                { companyPhone: { $in: variants } }
            ]
        };
    const rows = await User.find(q)
        .select("_id name companyName phone companyPhone companyLocation location profilePic")
        .limit(15)
        .session(session)
        .lean();
    return rows.map(u => ({
        id: sid(u._id),
        name: kind === "driver"
            ? u.name
            : ownerName(u),
        phone: u.phone || u.companyPhone,
        location: city(
            kind === "driver"
                ? u.location
                : u.companyLocation || u.location
        ),
        dp: u.profilePic || ""
    }));
}

/* ================= CREATE SUPPLY ================= */

async function createShipment(User, c, b) {
    writeAccess(c);
    confirmed(b);
    const requestId = oid(b.requestId);
    const materialId = oid(b.materialId);
    const dest = oid(b.destinationId);
    const key = stockField(b.section);
    const qty = Number(b.qty);
    if (
        !Number.isFinite(qty) ||
        qty <= 0 ||
        qty > 1e12
    ) {
        fail("Enter a valid positive quantity.");
    }
    if (!["company", "project"].includes(b.destinationType)) {
        fail("Select destination type.");
    }
    if (b.selfDelivery !== true && !b.driverId) {
        fail("Choose a driver or Self Delivery.");
    }
    if (b.selfDelivery === true && b.driverId) {
        fail("Choose only one delivery method.");
    }
    const reorderId = b.reorderId
        ? oid(b.reorderId)
        : null;
    return tx(async session => {
        const u = await owner(User, c, session);
        if (!u) fail("Company not found.", 404);
        /* ================= DUPLICATE PREVENTION ================= */
        const existing = (u.supplyData || []).find(x =>
            eq(x._id, requestId)
        );
        if (existing) {
            if (
                !eq(existing.materialId, materialId) ||
                !eq(existing.toDetails?.id, dest) ||
                Number(existing.qty) !== qty ||
                existing.destinationType !== b.destinationType ||
                !eq(existing.driverDetails?._id, b.driverId) ||
                !eq(existing.reorderOf, reorderId)
            ) {
                fail("This request ID is already used. Refresh and start a new supply.", 409);
            }
            return {
                success: true,
                answer: "This shipment was already recorded.",
                id: sid(requestId)
            };
        }
        const product = (u[key] || []).find(x =>
            eq(x._id, materialId)
        );
        if (!product || !product.productName) {
            fail("Stock item not found.", 404);
        }
        const available = Number(product.qty);
        if (!Number.isFinite(available) || qty > available) {
            fail("Insufficient stock. Available: " + product.qty, 409);
        }
        let recipient;
        let p;
        let prior;
        /* ================= DESTINATION COMPANY ================= */
        if (b.destinationType === "company") {
            if (reorderId || eq(dest, u._id)) {
                fail("Invalid company destination.");
            }
            recipient = await User.findOne({
                _id: dest,
                role: "company"
            })
            .select("_id name companyName companyLocation location")
            .session(session)
            .lean();
            if (!recipient) {
                fail("Destination company not found.", 404);
            }
        } else {
            /* ================= DESTINATION PROJECT ================= */
            const r = await canonicalProject(
                User,
                dest,
                session
            );
            recipient = r.u;
            p = r.p;
            if (
                p.status === "completed" ||
                p.inProject !== true ||
                !eq(p.projectId, dest)
            ) {
                fail("Project is not active or its master ID is missing.", 409);
            }
            if (reorderId) {
                const pending = (
                    await reorders(User, u, session)
                ).find(x =>
                    eq(x.id, reorderId) &&
                    eq(x.projectId, dest) &&
                    eq(x.materialId, materialId)
                );
                if (!pending) {
                    fail("Reorder already processed or not yours.", 409);
                }
                prior = p.materialStock.find(x =>
                    eq(x._id, reorderId)
                );
            } else {
                const allowed = await listProjects({
                    User,
                    context: c,
                    session
                });
                if (!allowed.projects.some(x =>
                    eq(x.projectId, dest)
                )) {
                    fail("Project is not in your assigned project list.", 403);
                }
                const matching = (
                    p.materialStock || []
                ).filter(x =>
                    eq(x.materialId, materialId)
                );
                if (matching.length > 1) {
                    fail("Multiple project stock cards exist. Use the exact reorder request.", 409);
                }
                prior = matching[0];
                if (prior) {
                    const old = (u.supplyData || []).find(x =>
                        eq(x._id, prior._id)
                    );
                    if (prior.reOrder || old?.dispatchStatus !== "delivered") {
                        fail("A shipment or reorder is already active for this project stock.", 409);
                    }
                }
            }
        }
        /* ================= DRIVER OR SELF DELIVERY ================= */
        let driver = null;
        if (!b.selfDelivery) {
            const d = await User.findOne({
                _id: oid(b.driverId),
                role: "labour",
                jobRole: /^driver$/i
            })
            .select("_id name phone profilePic location")
            .session(session)
            .lean();
            if (!d) {
                fail("Registered driver not found.", 404);
            }
            driver = {
                _id: d._id,
                name: d.name,
                phone: d.phone,
                dp: d.profilePic || "",
                location: city(d.location)
            };
        }
        const now = new Date();
        const destinationName = p
            ? p.projectName
            : ownerName(recipient);
        const row = {
            _id: requestId,
            materialId,
            materialName: product.productName,
            qty,
            images: product.images || [],
            toDetails: {
                id: dest,
                companyName: destinationName,
                location: city(
                    p
                        ? p.propertyDetails?.location
                        : recipient.companyLocation ||
                          recipient.location
                )
            },
            sourceCompanyId: u._id,
            destinationType: b.destinationType,
            ...(p ? { projectId: dest } : {}),
            suppliedDate: now,
            dispatchStatus: "shipped",
            driverDetails: driver,
            ...(reorderId ? { reorderOf: reorderId } : {})
        };
        /* ================= STOCK DEDUCTION ================= */
        const set = {
            [key + ".$.qty"]:
                b.section === "production"
                    ? String(available - qty)
                    : available - qty
        };
        if (b.section === "production") {
            set[key + ".$.updatedAt"] = now;
        }
        const updated = await User.updateOne(
            {
                _id: u._id,
                [key]: {
                    $elemMatch: {
                        _id: materialId,
                        qty: product.qty
                    }
                }
            },
            { $set: set },
            { session }
        );
        if (updated.matchedCount !== 1) {
            fail("Stock changed. Refresh and try again.", 409);
        }
        /* ================= SYNC EMPLOYEE COPIES ================= */
        const copySet = {
            [key + ".$.qty"]: set[key + ".$.qty"]
        };
        if (b.section === "production") {
            copySet[key + ".$.updatedAt"] = now;
        }
        await User.updateMany(
            {
                _id: { $ne: u._id },
                usedBy: sid(u._id),
                role: "customer",
                [key + "._id"]: materialId
            },
            { $set: copySet },
            { session }
        );
        /* ================= SAVE SUPPLY ================= */
        await User.updateMany(
            companyScope(u._id),
            {
                $push: {
                    supplyData: {
                        $each: [row],
                        $position: 0
                    }
                }
            },
            { session }
        );
        /* ================= DRIVER SUPPLY ================= */
        if (driver) {
            await User.updateOne(
                {
                    _id: driver._id,
                    role: "labour"
                },
                {
                    $push: {
                        supplyData: {
                            $each: [row],
                            $position: 0
                        }
                    }
                },
                { session }
            );
            if (p) {
                await User.updateOne(
                    {
                        _id: driver._id,
                        role: "labour",
                        "projectData.projectId": { $ne: dest }
                    },
                    {
                        $push: {
                            projectData: {
                                projectId: dest,
                                projectName: p.projectName,
                                cover: p.cover || "",
                                status: "onprogress",
                                inProject: true,
                                inventoryOnly: true,
                                materialStock: [],
                                projectLabour: [],
                                propertyOwners: [],
                                supportSources: []
                            }
                        }
                    },
                    { session }
                );
            }
        }
        /* ================= RECEIVER IMPORT ================= */
        if (!p) {
            const importRow = {
                _id: requestId,
                materialId,
                materialName: row.materialName,
                qty,
                images: row.images,
                fromDetails: {
                    id: u._id,
                    companyName: ownerName(u),
                    location: city(
                        u.companyLocation || u.location
                    )
                },
                suppliedDate: now,
                importDate: now,
                dispatchStatus: "shipped",
                driverDetails: driver
            };
            await User.updateMany(
                companyScope(recipient._id),
                {
                    $push: {
                        importData: {
                            $each: [importRow],
                            $position: 0
                        }
                    }
                },
                { session }
            );
        } else {
            /* ================= PROJECT MATERIAL STOCK ================= */
            const st = {
                _id: requestId,
                materialId,
                materialName: row.materialName,
                qty,
                images: row.images,
                suppliedDate: now,
                sourceCompanyId: u._id,
                dispatchStatus: "shipped",
                reOrder: false,
                note: "",
                driverDetails: driver
            };
            if (prior) {
                const r = await User.updateMany(
                    {
                        ...projectScope(dest),
                        projectData: {
                            $elemMatch: {
                                projectId: dest,
                                "materialStock._id": prior._id
                            }
                        }
                    },
                    {
                        $set: {
                            "projectData.$[p].materialStock.$[s]": st
                        }
                    },
                    {
                        session,
                        arrayFilters: [
                            { "p.projectId": dest },
                            { "s._id": prior._id }
                        ]
                    }
                );
                if (!r.matchedCount) {
                    fail("Project stock changed.", 409);
                }
            }
            await User.updateMany(
                projectScope(dest),
                {
                    $push: {
                        "projectData.$[p].materialStock": {
                            $each: [st],
                            $position: 0
                        }
                    }
                },
                {
                    session,
                    arrayFilters: [
                        {
                            "p.projectId": dest,
                            "p.materialStock._id": {
                                $ne: requestId
                            }
                        }
                    ]
                }
            );
        }
        /* ================= SHIPMENT NOTIFICATION ================= */
        await notice(User, {
            companyIds: [recipient._id],
            sender: u,
            type: "material_shipped",
            title: "Material Shipped",
            message:
                row.materialName +
                " (" + qty + ") shipped to " +
                destinationName + ".",
            pid: p ? dest : "",
            session
        });
        return {
            success: true,
            answer:
                row.materialName +
                " (" + qty + ") shipped to " +
                destinationName + " successfully.",
            id: sid(requestId)
        };
    });
}

/* ================= MARK DELIVERED ================= */

async function deliver(User, c, itemId, body) {
    writeAccess(c);
    confirmed(body);
    const id = oid(itemId);
    return tx(async session => {
        const u = await owner(User, c, session);
        const x = u?.supplyData?.find(y =>
            eq(y._id, id)
        );
        if (!x) {
            fail("Shipment not found in your company.", 404);
        }
        if (x.dispatchStatus === "delivered") {
            return {
                success: true,
                answer: "This shipment is already delivered."
            };
        }
        if (x.dispatchStatus !== "shipped") {
            fail("Only shipped records can be delivered.", 409);
        }
        const now = new Date();
        const dest = x.toDetails?.id;
        let recipient =
            x.destinationType === "project"
                ? null
                : await User.findOne({
                    _id: dest,
                    role: "company"
                })
                .select("_id")
                .session(session)
                .lean();
        let p;
        if (!recipient) {
            const r = await canonicalProject(
                User,
                dest,
                session
            );
            recipient = r.u;
            p = r.p;
        }
        const set = {
            "supplyData.$.dispatchStatus": "delivered",
            "supplyData.$.deliveredAt": now,
            "supplyData.$.importDate": now
        };
        await User.updateMany(
            {
                ...companyScope(u._id),
                "supplyData._id": id
            },
            { $set: set },
            { session }
        );
        if (p) {
            await User.updateMany(
                {
                    ...projectScope(dest),
                    "projectData.materialStock._id": id
                },
                {
                    $set: {
                        "projectData.$[p].materialStock.$[s].dispatchStatus": "delivered",
                        "projectData.$[p].materialStock.$[s].deliveredAt": now
                    }
                },
                {
                    session,
                    arrayFilters: [
                        { "p.projectId": dest },
                        { "s._id": id }
                    ]
                }
            );
        } else {
            await User.updateMany(
                {
                    ...companyScope(recipient._id),
                    "importData._id": id
                },
                {
                    $set: {
                        "importData.$.dispatchStatus": "delivered",
                        "importData.$.deliveredAt": now,
                        "importData.$.importDate": now
                    }
                },
                { session }
            );
        }
        /* ================= DRIVER CLEANUP ================= */
        await User.updateMany(
            {
                role: "labour",
                "supplyData._id": id
            },
            {
                $pull: {
                    supplyData: { _id: id }
                }
            },
            { session }
        );
        if (p && x.driverDetails?._id) {
            await User.updateOne(
                {
                    _id: x.driverDetails._id,
                    role: "labour",
                    supplyData: {
                        $not: {
                            $elemMatch: {
                                "toDetails.id": dest,
                                dispatchStatus: "shipped"
                            }
                        }
                    }
                },
                {
                    $pull: {
                        projectData: {
                            projectId: dest,
                            inventoryOnly: true,
                            materialStock: { $size: 0 }
                        }
                    }
                },
                { session }
            );
        }
        /* ================= DELIVERED NOTIFICATION ================= */
        await notice(User, {
            companyIds: [u._id, recipient._id],
            sender: u,
            type: "material_delivered",
            title: "Material Delivered",
            message:
                x.materialName +
                " (" + x.qty + ") delivered to " +
                x.toDetails?.companyName + ".",
            pid: p ? dest : "",
            session
        });
        return {
            success: true,
            answer:
                x.materialName +
                " marked delivered on " +
                localDay(now) + "."
        };
    });
}

/* ================= EXPRESS ROUTES ================= */

function createCompanyInventoryRoutes({ User, verifyToken, verifyAgentAccess }) {
    const router = express.Router();
    router.use(
        verifyToken,
        verifyAgentAccess
    );
    const handle = fn => async (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        try {
            const result = await fn(
                req,
                req.agentContext
            );
            res.json(result);
        } catch (e) {
            console.error("AI inventory:", e.name);
            res.status(e.status || 500).json({
                success: false,
                message: e.status
                    ? e.message
                    : "Inventory operation failed."
            });
        }
    };

    /* ================= OVERVIEW ================= */

    router.get(
        "/overview",
        handle(async (req, c) =>
            overview(User, c)
        )
    );

    /* ================= DRIVER AND COMPANY LOOKUP ================= */

    router.get(
        "/lookup/:kind",
        handle(async (req, c) => {
            writeAccess(c);
            if (!["company", "driver"].includes(req.params.kind)) {
                fail("Invalid search.");
            }
            return {
                success: true,
                rows: await lookup(
                    User,
                    c,
                    req.params.kind,
                    req.query.phone
                )
            };
        })
    );

    /* ================= CREATE SUPPLY ================= */

    router.post(
        "/supply",
        handle(async (req, c) =>
            createShipment(
                User,
                c,
                req.body || {}
            )
        )
    );

    /* ================= DELIVERY ================= */

    router.post(
        "/supply/:id/deliver",
        handle(async (req, c) =>
            deliver(
                User,
                c,
                req.params.id,
                req.body || {}
            )
        )
    );

    /* ================= PRIORITY NOTIFICATIONS ================= */

    router.get(
        "/notices",
        handle(async (req, c) => {
            const rows = await Notification.find({
                recipients: {
                    $elemMatch: {
                        userId: c.userId,
                        isRead: false
                    }
                },
                type: {
                    $in: [
                        "material_reorder",
                        "material_delivered"
                    ]
                }
            })
            .sort({ createdAt: -1 })
            .limit(30)
            .select("title message type createdAt projectId")
            .lean();
            return {
                success: true,
                notifications: rows.map(x => ({
                    ...x,
                    isRead: false
                }))
            };
        })
    );
    return router;
}

/* ================= EXPORTS ================= */

module.exports = createCompanyInventoryRoutes;
module.exports.prepareInventoryAction = prepareInventoryAction;
module.exports.notifyManualDelivery = notifyManualDelivery;
module.exports.notifyManualReorder = notifyManualReorder;
module.exports._test = {
    localDay,
    inventoryParams,
    filterRows
};