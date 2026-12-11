const normalizeRole = (value) =>
    String(value || "")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, "");
const allowedSubRoles = new Set([
    "superadmin",
    "admin",
    "inventorymanager",
    "projectmanager"
]);
function permissionError(message, status = 403) {
    const error = new Error(message);
    error.status = status;
    return error;
}
async function getAgentContext(User, authUserId) {
    if (!authUserId) {
        throw permissionError("Authentication required", 401);
    }
    const user = await User.findById(authUserId)
        .select("_id name role subRole usedBy isActiveForVendor")
        .lean();
    if (!user) {
        throw permissionError("User not found", 401);
    }
    const role = normalizeRole(user.role);
    const subRole = normalizeRole(user.subRole);
    const allowed = role === "company" || (
        role === "customer" && allowedSubRoles.has(subRole)
    );
    if (!allowed) {
        throw permissionError("You do not have permission to access Hatvisor AI Agent");
    }
    if (role === "customer" && (!user.usedBy || user.isActiveForVendor === false)) {
        throw permissionError("Active company membership is required");
    }
    const companyId =
        role === "company"
            ? String(user._id)
            : String(user.usedBy);
    const company = await User.findOne({
        _id: companyId,
        role: "company"
    })
        .select("_id companyName subscription")
        .lean();
    if (!company) {
        throw permissionError("Associated company not found");
    }
    return {
        userId: String(user._id),
        userName: user.name || "User",
        role,
        subRole,
        companyId: String(company._id),
        companyName: company.companyName || "Company",
        subscription: company.subscription
    };
}
module.exports = {
    getAgentContext,
    normalizeRole
};
