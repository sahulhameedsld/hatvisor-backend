const RADIUS_STAGES = [5, 10, 25, 50, 100];
function getCoordinates(location) {
    const rawLat = location?.lat ?? location?.latitude;
    const rawLng = location?.lng ?? location?.longitude;
    if (rawLat == null || rawLng == null || String(rawLat).trim() === "" || String(rawLng).trim() === "") {
        return null;
    }
    const lat = Number(rawLat);
    const lng = Number(rawLng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        return null;
    }
    return { lat, lng };
}
function calculateDistance(lat1, lng1, lat2, lng2) {
    const toRad = value => value * Math.PI / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(lat1)) *
        Math.cos(toRad(lat2)) *
        Math.sin(dLng / 2) ** 2;
    return 6371 * 2 *
        Math.asin(Math.sqrt(Math.min(1, a)));
}

function escapeRegex(value) {
    return value.replace(
        /[.*+?^${}()|[\]\\]/g,
        "\\$&"
    );
}
async function searchNearbyLabours({
    User,
    context,
    jobRole,
    location
}) {
    const operator = await User.findById(
        context.userId
    )
        .select("location")
        .lean();
    // Live GPS first, profile location fallback
    const coords = getCoordinates(location) || getCoordinates(operator?.location);
    if (!coords) {
        return {
            success: true,
            answer: "Please enable GPS or update your profile location.",
            action: "SEARCH_LABOUR",
            status: "location_required",
            data: null
        };
    }
    const requestedRole = typeof jobRole === "string"
        ? jobRole.trim()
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
    const roleLabel = searchAllRoles
        ? "available"
        : requestedRole;

    // PUBLIC POOL ELIGIBILITY
    const filter = {
        _id: { $ne: context.userId },
        role: "labour",
        attendanceStatus: "OUT",
        overtime: { $ne: true },
        "supplyData.dispatchStatus": {
            $ne: "shipped"
        },
        assignType: {
            $in: ["", null, "removed"]
        },
        ...(!searchAllRoles && {
            jobRole: {
                $regex: escapeRegex(requestedRole),
                $options: "i"
            }
        })        
    };
    // Fetch only fields required by labour cards
    const allLabours = await User.find(filter)
        .select(
            "_id name jobRole profilePic phone rating ratedBy location city"
        )
        .lean();
    const nearbyLabours = [];
    for (const labour of allLabours) {
        const labourCoords = getCoordinates(
            labour.location
        );
        if (!labourCoords) continue;
        const distance = calculateDistance(
            coords.lat,
            coords.lng,
            labourCoords.lat,
            labourCoords.lng
        );
        if (distance > 100) continue;
        nearbyLabours.push({
            _id: String(labour._id),
            name: labour.name || "Worker",
            jobRole: labour.jobRole || "",
            profilePic: labour.profilePic || "",
            phone: labour.phone || "",
            rating: labour.rating || 0,
            ratingCount: Array.isArray(labour.ratedBy)
                ? labour.ratedBy.length
                : 0,
            city:
                labour.location?.city ||
                labour.city ||
                "",
            distance
        });
    }
    // Nearest labour first
    nearbyLabours.sort((a, b) => a.distance - b.distance);
    let selectedRadius = 100;
    let matchedLabours = [];
    // Progressive radius search
    for (const radius of RADIUS_STAGES) {
        const matches = nearbyLabours.filter(
            labour => labour.distance <= radius
        );
        if (matches.length > 0) {
            selectedRadius = radius;
            matchedLabours = matches;
            break;
        }
    }
    if (matchedLabours.length === 0) {
        return {
            success: true,
            answer: `No matching ${roleLabel} workers found within 100 km.`,
            action: "SEARCH_LABOUR",
            status: "no_results",
            data: {
                jobRole,
                radius: 100,
                count: 0,
                labours: []
            }
        };
    }
    // Limit initial response size
    const labours = matchedLabours
        .slice(0, 50)
        .map(labour => ({
            ...labour,
            distance: Number(
                labour.distance.toFixed(2)
            )
        }));
    return {
        success: true,
        answer:
            `Found ${matchedLabours.length} matching ${roleLabel} workers within ${selectedRadius} km. ` +
            `Showing ${labours.length} workers. Their availability must be confirmed before assignment.`,
        action: "SEARCH_LABOUR",
        status: "completed",
        data: {
            jobRole: searchAllRoles ? "ALL" : requestedRole,
            radius: selectedRadius,
            count: matchedLabours.length,
            labours,
            hasMore: matchedLabours.length > labours.length
        }
    };
}
module.exports = {
    searchNearbyLabours
};