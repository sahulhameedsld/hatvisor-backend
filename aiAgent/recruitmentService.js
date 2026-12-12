const mongoose = require("mongoose");
const AIRecruitment = require("./recruitmentModel");
const {
    searchNearbyLabours
} = require("./labourService");

/* ================= RECRUITMENT SETTINGS ================= */

const MAX_RECRUITMENT_LABOURS = 50;
const CONFIRMATION_EXPIRY_MS = 10 * 60 * 1000;

/* ================= ERROR HELPER ================= */

function recruitmentError(message, status = 400) {
    const error = new Error(message);
    error.status = status;
    return error;
}

/* ================= RECRUITMENT SUMMARY ================= */

function getRecruitmentSummary(recruitment) {
    const labours = recruitment.labours || [];
    const summary = {
        total: labours.length,
        sent: labours.filter(
            labour => labour.messageStatus === "sent"
        ).length,
        available: labours.filter(
            labour =>
                labour.messageStatus === "sent" &&
                labour.replyStatus === "available"
        ).length,
        notAvailable: labours.filter(
            labour =>
                labour.messageStatus === "sent" &&
                labour.replyStatus === "not_available"
        ).length,
        awaitingReply: labours.filter(
            labour =>
                labour.messageStatus === "sent" &&
                labour.replyStatus === "pending"
        ).length,
        pending: labours.filter(
            labour => labour.messageStatus === "pending"
        ).length,
        sending: labours.filter(
            labour => labour.messageStatus === "sending"
        ).length,
        failed: labours.filter(
            labour => labour.messageStatus === "failed"
        ).length,
        skipped: labours.filter(
            labour => labour.messageStatus === "skipped"
        ).length
    };
    return {
        recruitmentId: String(recruitment._id),
        companyName: recruitment.companyName,
        jobRole: recruitment.jobRole,
        radius: recruitment.radius,
        totalMatched: recruitment.totalMatched,
        status: recruitment.status,
        confirmationExpiresAt: recruitment.confirmationExpiresAt,
        expiresAt: recruitment.expiresAt,
        createdAt: recruitment.createdAt,
        summary,
        labours: labours.map(labour => ({
            labourId: labour.labourId,
            name: labour.name,
            jobRole: labour.jobRole,
            distance: labour.distance,
            messageStatus: labour.messageStatus,
            replyStatus: labour.replyStatus,
            sentAt: labour.sentAt,
            repliedAt: labour.repliedAt
        }))
    };
}

/* ================= CREATE RECRUITMENT DRAFT ================= */

async function createRecruitmentDraft({
    User,
    context,
    jobRole,
    location
}) {
    if (!context?.companyId || !context?.userId) {
        throw recruitmentError("Recruitment permission required", 403);
    }
    let cleanJobRole = typeof jobRole === "string"
        ? jobRole.trim().slice(0, 80)
        : "";
    if (!cleanJobRole) {
        return {
            success: true,
            answer: "Which job role are you looking for?",
            action: "CONTACT_LABOUR",
            status: "needs_input",
            data: null
        };
    }

    /* ================= LIVE LABOUR SEARCH ================= */

    const searchResult = await searchNearbyLabours({
        User,
        context,
        jobRole: cleanJobRole,
        location
    });
    if (
        searchResult.status !== "completed" ||
        !Array.isArray(searchResult.data?.labours) ||
        searchResult.data.labours.length === 0
    ) {
        return searchResult;
    }

    cleanJobRole = searchResult.data.jobRole;
    const searchAllRoles = cleanJobRole === "ALL";
    const roleLabel = searchAllRoles
        ? "available"
        : cleanJobRole;

    /* ================= SELECT ELIGIBLE WORKERS ================= */

    const uniqueLabours = new Map();
    for (const labour of searchResult.data.labours) {
        if (!labour._id || !mongoose.isValidObjectId(labour._id)) {
            continue;
        }
        const labourId = String(labour._id);
        if (!uniqueLabours.has(labourId)) {
            uniqueLabours.set(labourId, {
                labourId,
                name: labour.name || "Worker",
                jobRole: labour.jobRole || (
                    searchAllRoles ? "Unspecified" : cleanJobRole
                ),
                distance: Number.isFinite(labour.distance)
                    ? labour.distance
                    : null,
                messageStatus: "pending",
                replyStatus: "pending"
            });
        }
    }
    const selectedLabours = Array
        .from(uniqueLabours.values())
        .slice(0, MAX_RECRUITMENT_LABOURS);
    if (selectedLabours.length === 0) {
        return {
            success: true,
            answer: "No eligible workers found for recruitment.",
            action: "CONTACT_LABOUR",
            status: "no_results",
            data: null
        };
    }

    /* ================= SAVE RECRUITMENT DRAFT ================= */

    const recruitment = await AIRecruitment.create({
        companyId: context.companyId,
        companyName: context.companyName,
        createdBy: context.userId,
        createdByName: context.userName,
        jobRole: cleanJobRole,
        radius: searchResult.data.radius,
        totalMatched: searchResult.data.count,
        status: "awaiting_confirmation",
        labours: selectedLabours,
        confirmationExpiresAt: new Date(
            Date.now() + CONFIRMATION_EXPIRY_MS
        )
    });
    return {
        success: true,
        answer:
            `Found ${searchResult.data.count} matching ` +
            `${roleLabel} workers within ` +
            `${searchResult.data.radius} km. ` +
            `Shall I send an availability enquiry to ` +
            `${selectedLabours.length} workers on behalf of ` +
            `${context.companyName}?`,
        action: "CONTACT_LABOUR",
        status: "awaiting_confirmation",
        data: getRecruitmentSummary(recruitment)
    };
}

/* ================= GET RECRUITMENT STATUS ================= */

async function getRecruitmentStatus({ User, context, recruitmentId }) {
    if (!context?.companyId || !context?.userId) {
        throw recruitmentError("Recruitment permission required", 403);
    }
    if (typeof recruitmentId !== "string" || !mongoose.isValidObjectId(recruitmentId)) {
        throw recruitmentError("Invalid recruitment request", 400);
    }
    const filter = {
        _id: recruitmentId,
        companyId: context.companyId,
        createdBy: context.userId
    };

    /* ================= EXPIRE OLD REQUESTS ================= */

    const now = new Date();
    await AIRecruitment.updateOne({
        ...filter,
        status: "awaiting_confirmation",
        confirmationExpiresAt: {
            $lte: now
        }
    }, {
        $set: {
            status: "expired"
        }
    });
    await AIRecruitment.updateOne({
        ...filter,
        status: "active",
        expiresAt: {
            $ne: null,
            $lte: now
        }
    }, {
        $set: {
            status: "expired"
        }
    });
    const recruitment = await AIRecruitment
        .findOne(filter)
        .lean();
    if (!recruitment) {
        throw recruitmentError("Recruitment request not found", 404);
    }
    const data = getRecruitmentSummary(recruitment);
    
    /* ================= AVAILABLE WORKER DETAILS ================= */

    if (User) {
        const availableIds = data.labours
            .filter(worker =>
                worker.messageStatus === "sent" &&
                worker.replyStatus === "available"
            )
            .map(worker => worker.labourId);
        if (availableIds.length > 0) {
            const profiles = await User.find({
                _id: { $in: availableIds },
                role: "labour"
            })
                .select(
                    "_id profilePic phone rating ratedBy " +
                    "assignType attendanceStatus overtime supplyData"
                )
                .lean();
            const profileMap = new Map(
                profiles.map(profile => [
                    String(profile._id),
                    profile
                ])
            );
            data.labours = data.labours.map(worker => {
                const profile = profileMap.get(
                    String(worker.labourId)
                );
                if (!profile) return worker;
                const eligibleForAssignment =
                    ["", null, undefined, "removed"]
                        .includes(profile.assignType) &&
                    profile.attendanceStatus === "OUT" &&
                    profile.overtime !== true &&
                    profile.supplyData?.dispatchStatus !== "shipped";
                return {
                    ...worker,
                    profilePic: profile.profilePic || "",
                    phone: profile.phone || "",
                    rating: Number(profile.rating) || 0,
                    ratingCount: Array.isArray(profile.ratedBy)
                        ? profile.ratedBy.length
                        : 0,
                    eligibleForAssignment
                };
            });
        }
    }
    
    const { sent, available, notAvailable, awaitingReply } = data.summary;
    const totalReplied = available + notAvailable;
    data.summary.totalReplied = totalReplied;
    let answer = "Here is your recruitment status.";
    if (recruitment.status === "active") {
        answer =
            `${sent} workers contacted. ` +
            `${totalReplied} workers replied. ` +
            `${available} available, ` +
            `${notAvailable} not available, ` +
            `${awaitingReply} awaiting reply.`;
    } else if (recruitment.status === "completed") {
        answer =
            `All contacted workers have responded. ` +
            `${available} workers are available ` +
            `and ${notAvailable} are not available.`;
    } else if (recruitment.status === "expired") {
        answer =
            `This recruitment request has expired. ` +
            `${available} available, ` +
            `${notAvailable} not available, ` +
            `${awaitingReply} did not respond.`;
    } else if (recruitment.status === "sending") {
        answer = "Recruitment messages are being processed.";
    } else if (
        recruitment.status === "awaiting_confirmation"
    ) {
        answer = "Waiting for your confirmation.";
    } else if (recruitment.status === "cancelled") {
        answer = "Recruitment request cancelled.";
    } else if (recruitment.status === "failed") {
        answer = "No recruitment messages were sent.";
    }
    return {
        success: true,
        answer,
        action: "CHECK_LABOUR_REPLIES",
        status: recruitment.status,
        data
    };
}

/* ================= CONFIRM RECRUITMENT ================= */

async function confirmRecruitment({User, Message, context, recruitmentId}) {
    if (typeof recruitmentId !== "string" || !mongoose.isValidObjectId(recruitmentId)) {
        throw recruitmentError("Invalid recruitment request", 400);
    }
    const filter = {
        _id: recruitmentId,
        companyId: context.companyId,
        createdBy: context.userId
    };
    const now = new Date();
    const recruitment = await AIRecruitment.findOneAndUpdate(
        {
            ...filter,
            status: "awaiting_confirmation",
            confirmationExpiresAt: {
                $gt: now
            }
        },
        {
            $set: {
                status: "sending",
                confirmedAt: now,
                confirmedBy: context.userId,
                expiresAt: new Date(
                    Date.now() + 24 * 60 * 60 * 1000
                )
            }
        },
        {
            new: true
        }
    );
    if (!recruitment) {
        return await getRecruitmentStatus({ User, context, recruitmentId });
    }

    /* ================= SEND INDIVIDUAL MESSAGES ================= */

    for (const worker of recruitment.labours) {
        const workerFilter = {
            ...filter,
            status: "sending"
        };
        try {
            const labour = await User.findOne({
                _id: worker.labourId,
                role: "labour",
                attendanceStatus: "OUT",
                overtime: {
                    $ne: true
                },
                assignType: {
                    $in: ["", null, "removed"]
                },
                "supplyData.dispatchStatus": {
                    $ne: "shipped"
                },
                ...(recruitment.jobRole !== "ALL" && {
                    jobRole: worker.jobRole
                })
            })
            .select("_id name")
            .lean();
            if (!labour) {
                await AIRecruitment.updateOne(
                    {
                        ...workerFilter,
                        "labours.labourId":
                            worker.labourId
                    },
                    {
                        $set: {
                            "labours.$.messageStatus":
                                "skipped",
                            "labours.$.failureReason":
                                "Worker no longer eligible"
                        }
                    }
                );
                continue;
            }
            const recentRequest =
                await AIRecruitment.findOne({
                    _id: {
                        $ne: recruitment._id
                    },
                    companyId: context.companyId,
                    labours: {
                        $elemMatch: {
                            labourId: worker.labourId,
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
                .lean();
            if (recentRequest) {
                await AIRecruitment.updateOne(
                    {
                        ...workerFilter,
                        "labours.labourId":
                            worker.labourId
                    },
                    {
                        $set: {
                            "labours.$.messageStatus":
                                "skipped",
                            "labours.$.failureReason":
                                "Recently contacted"
                        }
                    }
                );
                continue;
            }
            const messageId = new mongoose.Types.ObjectId();
            const workerRole =
                worker.jobRole &&
                worker.jobRole !== "Unspecified" &&
                worker.jobRole !== "ALL"
                    ? `${worker.jobRole} workers`
                    : "available workers";
            const messageText =
                `Hello ${labour.name || "Worker"}, ` +
                `${recruitment.companyName} is looking ` +
                `for ${workerRole}. ` +
                `Are you available for work?\n\n` +
                `Please select Yes, Available or ` +
                `Not Available below.\n\n` +
                `This is an automated availability ` +
                `enquiry from Hatvisor AI.`;

            /* ================= ATOMIC MESSAGE SAVE ================= */

            const session = await mongoose.startSession();
            try {
                await session.withTransaction(
                    async () => {
                        const updated = await AIRecruitment.updateOne(
                            {
                                ...workerFilter,
                                labours: {
                                    $elemMatch: {
                                        labourId:
                                            worker.labourId,
                                        messageStatus:
                                            "pending"
                                    }
                                }
                            },
                            {
                                $set: {
                                    "labours.$.messageId":
                                        String(messageId),
                                    "labours.$.messageStatus":
                                        "sent",
                                    "labours.$.sentAt":
                                        new Date()
                                }
                            },
                            {
                                session
                            }
                        );
                        if (updated.modifiedCount !== 1) {
                            return;
                        }
                        await Message.create(
                            [{
                                _id: messageId,
                                senderId: context.userId,
                                receiverId: worker.labourId,
                                text: messageText,
                                productId: null
                            }],
                            {
                                session
                            }
                        );
                    }
                );
            } finally {
                await session.endSession();
            }
        } catch (error) {
            console.error("AI recruitment message failed:", error.name);
            await AIRecruitment.updateOne(
                {
                    ...workerFilter,
                    labours: {
                        $elemMatch: {
                            labourId: worker.labourId,
                            messageStatus: "pending"
                        }
                    }
                },
                {
                    $set: {
                        "labours.$.messageStatus":
                            "failed",
                        "labours.$.failureReason":
                            "Unable to save message"
                    }
                }
            );
        }
    }

    /* ================= FINAL RECRUITMENT STATUS ================= */

    const latest = await AIRecruitment.findOne(filter);
    const sentCount = latest.labours.filter(
        worker => worker.messageStatus === "sent"
    ).length;
    await AIRecruitment.updateOne(
        {
            ...filter,
            status: "sending"
        },
        {
            $set: {
                status: sentCount > 0
                    ? "active"
                    : "failed"
            }
        }
    );
    const result = await getRecruitmentStatus({
        context,
        recruitmentId
    });
    return {
        ...result,
        action: "CONTACT_LABOUR",
        answer: sentCount > 0
            ? `Availability enquiries sent to ${sentCount} workers. Waiting for their replies.`
            : "No recruitment messages were sent. Workers may no longer be eligible or were recently contacted."
    };
}

/* ================= CANCEL RECRUITMENT ================= */

async function cancelRecruitment({
    context,
    recruitmentId
}) {
    if (
        typeof recruitmentId !== "string" ||
        !mongoose.isValidObjectId(recruitmentId)
    ) {
        throw recruitmentError(
            "Invalid recruitment request",
            400
        );
    }
    await AIRecruitment.updateOne(
        {
            _id: recruitmentId,
            companyId: context.companyId,
            createdBy: context.userId,
            status: "awaiting_confirmation",
            confirmationExpiresAt: {
                $gt: new Date()
            }
        },
        {
            $set: {
                status: "cancelled",
                cancelledAt: new Date()
            }
        }
    );
    const result = await getRecruitmentStatus({
        context,
        recruitmentId
    });
    return {
        ...result,
        answer: result.status === "cancelled"
            ? "Recruitment request cancelled. No messages were sent."
            : "This recruitment can no longer be cancelled."
    };
}

/* ================= RECRUITMENT HISTORY ================= */

async function getRecruitmentHistory({ context }) {
    if (!context?.companyId || !context?.userId) {
        throw recruitmentError("Recruitment permission required", 403);
    }
    const filter = {
        companyId: context.companyId,
        createdBy: context.userId
    };
    const now = new Date();
    await AIRecruitment.updateMany({
        ...filter,
        status: "awaiting_confirmation",
        confirmationExpiresAt: { $lte: now }
    }, {
        $set: { status: "expired" }
    });
    await AIRecruitment.updateMany({
        ...filter,
        status: "active",
        expiresAt: {
            $ne: null,
            $lte: now
        }
    }, {
        $set: { status: "expired" }
    });
    const recruitments = await AIRecruitment
        .find(filter)
        .sort({ createdAt: -1 })
        .limit(50)
        .lean();
    return {
        success: true,
        recruitments: recruitments.map(
            getRecruitmentSummary
        )
    };
}

/* ================= CHECK LABOUR REPLIES ================= */

async function checkLabourReplies({context, User, recruitmentId, jobRole}) {
    if (!context?.companyId || !context?.userId) {
        throw recruitmentError("Recruitment permission required", 403);
    }
    let selectedId = recruitmentId;
    if (!selectedId) {
        const filter = {
            companyId: context.companyId,
            createdBy: context.userId,
            confirmedAt: { $ne: null }
        };
        const requestedRole = typeof jobRole === "string"
            ? jobRole.trim().slice(0, 80)
            : "";
        const normalizedRole = requestedRole
            .toLowerCase()
            .replace(/[\s_-]+/g, "");
        const searchAllRoles = [
            "all",
            "any",
            "anyjobrole",
            "alljobroles",
            "anyrole",
            "allroles",
            "anylabour",
            "anyworker",
            "allworkers",
            "anyone"
        ].includes(normalizedRole);
        if (requestedRole && !searchAllRoles) {
            const escapedRole = requestedRole
                .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const roleRegex = new RegExp(
                `^${escapedRole}$`,
                "i"
            );
            filter.$or = [
                { jobRole: roleRegex },
                {
                    jobRole: "ALL",
                    labours: {
                        $elemMatch: {
                            jobRole: roleRegex,
                            messageStatus: "sent"
                        }
                    }
                }
            ];
        }
        const recruitment = await AIRecruitment
            .findOne(filter)
            .sort({ createdAt: -1 })
            .select("_id")
            .lean();
        if (!recruitment) {
            return {
                success: true,
                answer: "No previous recruitment requests found.",
                action: "CHECK_LABOUR_REPLIES",
                status: "no_results",
                data: null
            };
        }
        selectedId = String(recruitment._id);
    }
    return await getRecruitmentStatus({
        User,
        context,
        recruitmentId: selectedId
    });
}

/* ================= EXPORT SERVICES ================= */

module.exports = {
    createRecruitmentDraft,
    getRecruitmentStatus,
    getRecruitmentSummary,
    confirmRecruitment,
    cancelRecruitment,
    getRecruitmentHistory,
    checkLabourReplies
};