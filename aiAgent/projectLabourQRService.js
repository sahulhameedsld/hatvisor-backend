const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const { sameId, fail } = require("./projectDashboardService");

/* ================= QR TOKEN VERIFICATION ================= */

function verifyProjectLabourQR(qrData, expectedLabourId) {
    const prefix = "HATVISOR-LABOUR:";
    if (typeof qrData !== "string" || qrData.length > 4096 || !qrData.startsWith(prefix)) {
        fail("Invalid Hatvisor labour QR code");
    }
    if (!process.env.JWT_SECRET) {
        fail("QR verification is unavailable", 503);
    }
    const token = qrData.slice(prefix.length);
    const secret = crypto
        .createHmac("sha256", process.env.JWT_SECRET)
        .update("hatvisor-labour-attendance-qr-v1")
        .digest("hex");
    let decoded;
    try {
        decoded = jwt.verify(token, secret, {
            algorithms: ["HS256"],
            issuer: "hatvisor",
            audience: "hatvisor-attendance"
        });
    } catch (error) {
        if (error.name === "TokenExpiredError") {
            fail("QR code expired. Ask the labour to refresh the QR code.", 400);
        }
        fail("Invalid labour QR code", 400);
    }
    if (
        decoded.purpose !== "labour-attendance" ||
        !mongoose.isValidObjectId(decoded.labourId) ||
        typeof decoded.jti !== "string" ||
        !decoded.jti ||
        !Number.isFinite(decoded.exp)
    ) {
        fail("Invalid labour QR information");
    }
    if (
        expectedLabourId != null && !sameId(decoded.labourId, expectedLabourId)
    ) {
        fail("Wrong labour QR. Scan the selected labour's QR code.", 409);
    }
    return decoded;
}

module.exports = {
    verifyProjectLabourQR
};