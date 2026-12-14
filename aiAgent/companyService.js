const mongoose = require("mongoose");

const RADIUS_STAGES = [5, 10, 25, 50, 100];

function serviceError(message, status = 400) {
    const error = new Error(message);
    error.status = status;
    return error;
}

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
    return {
        lat,
        lng,
        city: String(location?.city || "").slice(0, 100)
    };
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

/* ================= COMPANY SEARCH ================= */

async function searchNearbyCompanies({User, context, keyword, location}) {
    const searchText = typeof keyword === "string"
        ? keyword.trim().slice(0, 120)
        : "";
    if (!searchText) {
        return {
            success: true,
            action: "CHAT",
            status: "needs_input",
            answer: "Which category, product or type of company are you looking for?",
            data: null
        };
    }
    const operator = await User.findById(
        context.userId
    )
        .select("location")
        .lean();
    const coords = getCoordinates(location) || getCoordinates(operator?.location);
    if (!coords) {
        return {
            success: true,
            action: "SEARCH_COMPANY",
            status: "location_required",
            answer: "Please select a search location.",
            data: {
                keyword: searchText,
                companies: []
            }
        };
    }
    const searchAll = [
        "all",
        "any",
        "all companies",
        "any company"
    ].includes(searchText.toLowerCase());
    const filter = {
        _id: {
            $ne: context.companyId
        },
        role: "company"
    };
    if (!searchAll) {
        const regex = new RegExp(
            escapeRegex(searchText),
            "i"
        );
        filter.$or = [
            { companyName: regex },
            { category: regex },
            { tag: regex },
            { aboutCompany: regex },
            { "products.name": regex },
            { "products.type": regex }
        ];
    }
    const companies = await User.find(filter)
        .select(
            "_id companyName companyLogo category tag " +
            "aboutCompany companyPhone phone companyLocation " +
            "rating ratedBy"
        )
        .lean();
    const nearbyCompanies = [];
    for (const company of companies) {
        const companyCoords = getCoordinates(
            company.companyLocation
        );
        if (!companyCoords) continue;
        const distance = calculateDistance(
            coords.lat,
            coords.lng,
            companyCoords.lat,
            companyCoords.lng
        );
        if (distance > 100) continue;
        nearbyCompanies.push({
            _id: String(company._id),
            companyName: company.companyName || "Company",
            companyLogo: company.companyLogo || "",
            category: company.category || "",
            tag: company.tag || "",
            phone: company.companyPhone || company.phone || "",
            city: company.companyLocation?.city || "",
            rating: company.rating || 0,
            ratingCount: Array.isArray(company.ratedBy)
                ? company.ratedBy.length
                : 0,
            distance
        });
    }
    nearbyCompanies.sort((a, b) => a.distance - b.distance);
    let selectedRadius = 100;
    let matchedCompanies = [];
    for (const radius of RADIUS_STAGES) {
        const matches = nearbyCompanies.filter(
            company => company.distance <= radius
        );
        if (matches.length > 0) {
            selectedRadius = radius;
            matchedCompanies = matches;
            break;
        }
    }
    const results = matchedCompanies
        .slice(0, 50)
        .map(company => ({
            ...company,
            distance: Number(company.distance.toFixed(2))
        }));
    const city = coords.city || "Selected location";
    return {
        success: true,
        action: "SEARCH_COMPANY",
        status: results.length
            ? "completed"
            : "no_results",
        answer: results.length
            ? `Found ${matchedCompanies.length} matching companies ` +
              `within ${selectedRadius} km of ${city}. ` +
              `Showing ${results.length} companies. ` +
              `Would you like to continue with this location ` +
              `or change the search location?`
            : `No matching companies found within 100 km of ${city}. ` +
              `Would you like to change the keyword or location?`,
        data: {
            keyword: searchText,
            location: coords,
            city,
            radius: selectedRadius,
            count: matchedCompanies.length,
            companies: results,
            hasMore: matchedCompanies.length > results.length
        }
    };
}

/* ================= COMPANY DETAILS ================= */

async function getCompanyDetails({
    User,
    companyId
}) {
    if (!mongoose.isValidObjectId(companyId)) {
        throw serviceError("Invalid company");
    }
    const company = await User.findOne({
        _id: companyId,
        role: "company"
    })
        .select(
            "_id companyName companyLogo category tag " +
            "aboutCompany companyPhone phone companyLocation products"
        )
        .lean();
    if (!company) {
        throw serviceError("Company not found", 404);
    }
    return {
        _id: String(company._id),
        companyName: company.companyName || "Company",
        companyLogo: company.companyLogo || "",
        category: company.category || "",
        tag: company.tag || "",
        aboutCompany: company.aboutCompany || "",
        phone: company.companyPhone || company.phone || "",
        city: company.companyLocation?.city || "",
        products: (company.products || []).map(product => ({
            _id: String(product._id),
            name: product.name || "",
            price: product.price || "",
            type: product.type || [],
            image: product.image || ""
        }))
    };
}

/* ================= COMPANY EMPLOYEES ================= */

async function getCompanyEmployees({User, companyId}) {
    if (!mongoose.isValidObjectId(companyId)) {
        throw serviceError("Invalid company");
    }
    const company = await User.exists({
        _id: companyId,
        role: "company"
    });
    if (!company) {
        throw serviceError("Company not found", 404);
    }
    const employees = await User.find({
        role: "customer",
        createdBy: String(companyId),
        subRole: {
            $nin: [null, ""],
            $exists: true
        },
        isActiveForVendor: {
            $ne: false
        }
    })
        .select("_id name profilePic designation subRole")
        .lean();
    return employees.map(employee => ({
        _id: String(employee._id),
        name: employee.name || "Employee",
        profilePic: employee.profilePic || "",
        designation: employee.designation || "",
        subRole: employee.subRole || ""
    }));
}

module.exports = {
    searchNearbyCompanies,
    getCompanyDetails,
    getCompanyEmployees
};