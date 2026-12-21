const mongoose = require("mongoose");
const path = require("path");
const {
    notifyProjectCreated
} = require("./projectNotificationService");
const idOf = value => String(value || "");
const fail = (message, status = 400) => {
    const error = new Error(message);
    error.status = status;
    throw error;
};
const validId = value => {
    if (!mongoose.isValidObjectId(value)) {
        fail("Invalid project or member ID");
    }
    return new mongoose.Types.ObjectId(value);
};
const projectKey = project => idOf(project.projectId || project._id);
const normalizeRole = value => String(value || "")
    .toLowerCase()
    .replace(/\s+/g, "");

/* ================= TRANSACTION ================= */

async function transaction(callback) {
    const session = await mongoose.startSession();
    try {
        let result;
        await session.withTransaction(async () => {
            result = await callback(session);
        });
        return result;
    } finally {
        await session.endSession();
    }
}

/* ================= COMPANY ACCESS ================= */

async function getCompany({User, context, session = null}) {
    const company = await User.findOne({
        _id: validId(context.companyId),
        role: "company"
    }).session(session);
    if (!company) {
        fail("Company not found", 404);
    }
    return company;
}

function requireAdmin(context) {
    if (context.role === "company") return;
    if (
        !["superadmin", "admin"].includes(
            normalizeRole(context.subRole)
        )
    ) {
        fail("Company administrator permission required", 403);
    }
}

/* ================= ACCESSIBLE PROJECTS ================= */

async function getAccessibleProjects({User, context, session = null}) {
    const company = await getCompany({
        User,
        context,
        session
    });
    let projects = (company.projectData || [])
        .filter(project => project.inProject === true);
    if (
        context.role !== "company" &&
        !["superadmin", "admin"].includes(
            normalizeRole(context.subRole)
        )
    ) {
        const employee = await User.findById(context.userId)
        .select("projectData")
        .session(session);
        const allowed = new Set(
            (employee?.projectData || [])
                .filter(item => item.inProject === true)
                .map(projectKey)
        );
        projects = projects.filter(project =>
            allowed.has(projectKey(project))
        );
    }
    return {
        company,
        projects
    };
}

/* ================= PROJECT LIST ================= */

async function listProjects(args) {
    const { projects } = await getAccessibleProjects(args);
    return {
        success: true,
        projects: projects.map(project => ({
            projectId: projectKey(project),
            projectName: project.projectName,
            cover: project.cover || "",
            status: project.status || "onprogress"
        }))
    };
}

/* ================= PROJECT COUNT ================= */

async function countProjects(args) {
    const { projects } = await getAccessibleProjects(args);
    const completed = projects.filter(
        project => project.status === "completed"
    ).length;
    const onprogress = projects.filter(
        project => !project.status || project.status === "onprogress"
    ).length;
    return {
        success: true,
        total: projects.length,
        completed,
        onprogress
    };
}

/* ================= FIND PROJECT ================= */

async function findProject({User, context, projectId, session = null}) {
    validId(projectId);
    const { company, projects } =
        await getAccessibleProjects({
            User,
            context,
            session
        });
    const project = projects.find(
        item => projectKey(item) === idOf(projectId)
    );
    if (!project) {
        fail("Project not found or access denied", 404);
    }
    return {
        company,
        project
    };
}

/* ================= PROJECT EDIT PERMISSION ================= */

function requireOwnedActiveProject(project, projectId) {
    if (idOf(project._id) !== idOf(projectId)) {
        fail("You do not own this project", 403);
    }
    if (project.status === "completed") {
        fail("Completed project cannot be edited", 409);
    }
}

/* ================= PROJECT INFORMATION ================= */

async function getProject(args) {
    const { project } = await findProject(args);
    return {
        success: true,
        project: {
            projectId: projectKey(project),
            projectName: project.projectName,
            cover: project.cover || "",
            status: project.status || "onprogress",
            propertyDetails: project.propertyDetails || {},
            propertyOwners: project.propertyOwners || [],
            supportSources: project.supportSources || []
        }
    };
}

/* ================= PHONE NUMBER LOOKUP ================= */

async function lookupMember({User, context, phone, type, session = null}) {
    const number = String(phone || "").trim();
    if (!/^\+?[0-9]{10,15}$/.test(number)) {
        fail("Enter a valid registered phone number");
    }
    if (!["owner", "support"].includes(type)) {
        fail("Invalid member type");
    }
    const filter = {
        _id: {
            $ne: validId(context.companyId)
        },

        $or: [
            { phone: number },
            { companyPhone: number }
        ]
    };
    if (type === "support") {
        filter.role = "company";
    } else {
        filter.$and = [{
            $or: [
                { role: "company" },
                {
                    role: "customer",
                    subRole: {
                        $in: [null, ""]
                    }
                }
            ]
        }];
    }
    const users = await User.find(filter)
        .select("_id name phone role companyName companyPhone companyLogo profilePic")
        .limit(10)
        .session(session)
        .lean();
    return {
        success: true,
        members: users.map(user => ({
            _id: idOf(user._id),
            name: user.companyName || user.name,
            phone: user.companyPhone || user.phone,
            logo: user.companyLogo || user.profilePic || "",
            role: user.role
        }))
    };
}

/* ================= VALIDATE MEMBER ================= */

async function resolveMember({User, context, memberId, type, session}) {
    const user = await User.findById(
        validId(memberId)
    )
    .select("_id name role subRole phone companyName companyPhone companyLogo profilePic")
    .session(session)
    .lean();
    if (!user) {
        fail("Registered member not found", 404);
    }
    if (idOf(user._id) === idOf(context.companyId)) {
        fail("Cannot add your own company");
    }
    if (type === "support" && user.role !== "company") {
        fail("Support source must be a company");
    }
    if (
        type === "owner" &&
        !(
            user.role === "company" ||
            (
                user.role === "customer" &&
                !user.subRole
            )
        )
    ) {
        fail("Invalid property owner");
    }
    return {
        _id: user._id,
        name: user.companyName || user.name,
        phone: user.companyPhone || user.phone,
        logo: user.companyLogo || user.profilePic || "",
        role: user.role,
        inProject: false,
        inLabour: false
    };
}

/* ================= VALIDATE LOCATION ================= */

function normalizeLocation(location) {
    if (!location) return null;
    if (
        location.lat === undefined ||
        location.lng === undefined ||
        location.lat === null ||
        location.lng === null ||
        location.lat === "" ||
        location.lng === ""
    ) {
        fail("Select a valid map location");
    }
    const lat = Number(location.lat);
    const lng = Number(location.lng);
    if (
        !Number.isFinite(lat) ||
        !Number.isFinite(lng) ||
        Math.abs(lat) > 90 ||
        Math.abs(lng) > 180
    ) {
        fail("Invalid project location");
    }
    return {
        lat,
        lng,
        city: String(location.city || "").slice(0, 200)
    };
}

/* ================= VALIDATE PROJECT NAME ================= */

function normalizeName(value) {
    const name = String(value || "").trim();
    if (!name || name.length > 200) {
        fail("Enter a valid project name");
    }
    return name;
}

/* ================= PROJECT COPY ================= */

function buildProjectCopy(project, inProject) {
    return {
        projectId: project.projectId || project._id,
        projectName: project.projectName,
        cover: project.cover || "",
        propertyDetails: project.propertyDetails,
        propertyOwners: project.propertyOwners || [],
        supportSources: project.supportSources || [],
        projectLabour: [],
        taskMedia: [],
        status: project.status || "onprogress",
        inProject,
        isPublic: false
    };
}

/* ================= ADD PROJECT COPY ================= */

async function addProjectCopy({
    User,
    userId,
    project,
    inProject,
    session
}) {
    const projectId = project.projectId || project._id;
    await User.updateOne(
        {
            _id: validId(userId),
            "projectData.projectId": {
                $ne: projectId
            }
        },
        {
            $push: {
                projectData: buildProjectCopy(
                    project,
                    inProject
                )
            }
        },
        {
            session,
            runValidators: true
        }
    );
}

/* ================= SYNC COMPANY EMPLOYEES ================= */

async function syncEmployees({User, companyId, project, inProject, session}) {
    const employees = await User.find({
        usedBy: idOf(companyId),
        isActiveForVendor: true,
        role: {
            $ne: "labour"
        }
    })
    .select("_id")
    .session(session)
    .lean();
    for (const employee of employees) {
        await addProjectCopy({
            User,
            userId: employee._id,
            project,
            inProject,
            session
        });
    }
}

/* ================= SYNC PROJECT MEMBER ================= */

async function syncMember({User, member, project, inProject, session}) {
    await addProjectCopy({
        User,
        userId: member._id,
        project,
        inProject,
        session
    });
    await syncEmployees({
        User,
        companyId: member._id,
        project,
        inProject,
        session
    });
}

/* ================= SYNC PROJECT INFORMATION ================= */

async function syncProjectInfo({User, project, session}) {
    const projectId = validId(projectKey(project));
    await User.updateMany(
        {
            "projectData.projectId": projectId
        },
        {
            $set: {
                "projectData.$[p].projectName": project.projectName,
                "projectData.$[p].cover": project.cover || "",
                "projectData.$[p].propertyDetails": project.propertyDetails,
                "projectData.$[p].propertyOwners": project.propertyOwners || [],
                "projectData.$[p].supportSources": project.supportSources || [],
                "projectData.$[p].status": project.status || "onprogress"
            }
        },
        {
            session,
            arrayFilters: [{
                "p.projectId": projectId
            }]
        }
    );
}

/* ================= CREATE PROJECT ================= */

async function createProject({User, context, body}) {
    requireAdmin(context);
    if (body.confirmed !== true) {
        fail("Project creation confirmation required");
    }
    return transaction(async session => {
        const company = await getCompany({
            User,
            context,
            session
        });
        const projectName = normalizeName(body.projectName);
        const owners = [];
        const supports = [];
        const ownerIds = [
            ...new Set(body.ownerIds || [])
        ];
        const supportIds = [
            ...new Set(body.supportIds || [])
        ];
        if (ownerIds.length > 50 || supportIds.length > 50) {
            fail("Too many project members");
        }
        for (const memberId of ownerIds) {
            owners.push(
                await resolveMember({
                    User,
                    context,
                    memberId,
                    type: "owner",
                    session
                })
            );
        }
        for (const memberId of supportIds) {
            if (ownerIds.includes(memberId)) {
                fail("A member cannot be both owner and support source");
            }
            supports.push(
                await resolveMember({
                    User,
                    context,
                    memberId,
                    type: "support",
                    session
                })
            );
        }
        const projectId = new mongoose.Types.ObjectId();
        company.projectData.push({
            _id: projectId,
            projectId,
            projectName,
            cover: "",
            propertyDetails: {
                about: String(
                    body.about || ""
                ).slice(0, 5000),
                location: normalizeLocation(body.location)
            },
            propertyOwners: owners,
            supportSources: supports,
            projectLabour: [],
            taskMedia: [],
            createdAt: new Date(),
            status: "onprogress",
            inProject: true,
            isPublic: false
        });
        await company.save({ session });
        const project = company.projectData.find(
            item => projectKey(item) === idOf(projectId)
        );
        await syncEmployees({
            User,
            companyId: context.companyId,
            project,
            inProject: true,
            session
        });
        for (const member of owners) {
            await syncMember({
                User,
                member,
                project,
                inProject: true,
                session
            });
        }
        for (const member of supports) {
            await syncMember({
                User,
                member,
                project,
                inProject: false,
                session
            });
        }
        await notifyProjectCreated({
            User,
            context,
            project,
            session
        });
        return {
            success: true,
            projectId: idOf(projectId),
            projectName,
            answer: `${projectName} created successfully.`
        };
    });
}

/* ================= EDIT PROJECT ================= */

async function updateProject({User, context, projectId, body}) {
    requireAdmin(context);
    if (body.confirmed !== true) {
        fail("Update confirmation required");
    }
    return transaction(async session => {
        const { company, project } =
            await findProject({
                User,
                context,
                projectId,
                session
            });
        requireOwnedActiveProject(project, projectId);
        if (body.projectName !== undefined) {
            project.projectName = normalizeName(body.projectName);
        }
        if (!project.propertyDetails) {
            project.propertyDetails = {};
        }
        if (body.about !== undefined) {
            project.propertyDetails.about = String(body.about).slice(0, 5000);
        }
        if (body.location !== undefined) {
            project.propertyDetails.location = normalizeLocation(body.location);
        }
        company.markModified("projectData");
        await company.save({ session });
        await syncProjectInfo({
            User,
            project,
            session
        });
        return {
            success: true,
            answer: `${project.projectName} updated successfully.`
        };
    });
}

/* ================= UPDATE PROJECT COVER ================= */

async function updateProjectCover({
    User,
    context,
    projectId,
    body,
    file
}) {
    requireAdmin(context);
    if (body.confirmed !== "true") {
        fail("Cover update confirmation required");
    }
    if (!file?.key) {
        fail("Select a cover image");
    }
    const cover = path.basename(file.key);
    if (!/\.(jpg|jpeg|png|webp)$/i.test(cover)) {
        fail("Invalid cover image");
    }
    return transaction(async session => {
        const { company, project } =
            await findProject({
                User,
                context,
                projectId,
                session
            });
        requireOwnedActiveProject(
            project,
            projectId
        );
        project.cover = cover;
        company.markModified("projectData");
        await company.save({ session });
        await syncProjectInfo({
            User,
            project,
            session
        });
        return {
            success: true,
            projectId: idOf(projectId),
            cover,
            answer: `${project.projectName} cover updated successfully.`
        };
    });
}

/* ================= ADD OWNER OR SUPPORT ================= */

async function addProjectMember({User, context, projectId, memberId, type, confirmed}) {
    requireAdmin(context);
    if (confirmed !== true) {
        fail("Member addition confirmation required");
    }
    if (!["owner", "support"].includes(type)) {
        fail("Invalid member type");
    }
    return transaction(async session => {
        const { company, project } =
            await findProject({
                User,
                context,
                projectId,
                session
            });
        requireOwnedActiveProject(project, projectId);
        const member = await resolveMember({
            User,
            context,
            memberId,
            type,
            session
        });
        const allMembers = [
            ...(project.propertyOwners || []),
            ...(project.supportSources || [])
        ];
        if (
            allMembers.some(item =>
                idOf(item._id) === idOf(member._id)
            )
        ) {
            fail("Member already exists in this project");
        }
        if (type === "owner") {
            project.propertyOwners.push(member);
        } else {
            project.supportSources.push(member);
        }
        company.markModified("projectData");
        await company.save({ session });
        await syncMember({
            User,
            member,
            project,
            inProject: type === "owner",
            session
        });
        await syncProjectInfo({
            User,
            project,
            session
        });
        return {
            success: true,
            answer: `${member.name} added to ${project.projectName} successfully.`
        };
    });
}

/* ================= REMOVE OR REPLACE PROJECT MEMBER ================= */

async function changeProjectMember({User, context, projectId, body}) {
    requireAdmin(context);
    if (body.confirmed !== true) {
        fail("Member change confirmation required");
    }
    const { type, operation } = body;
    if (!["owner", "support"].includes(type)) {
        fail("Invalid member type");
    }
    if (!["remove", "replace"].includes(operation)) {
        fail("Invalid member operation");
    }
    const oldMemberId = validId(body.memberId);
    return transaction(async session => {
        const { company, project } =
            await findProject({
                User,
                context,
                projectId,
                session
            });
        requireOwnedActiveProject(
            project,
            projectId
        );
        const field = type === "owner"
            ? "propertyOwners"
            : "supportSources";
        const members = project[field] || [];
        const oldMember = members.find(item =>
            idOf(item._id) === idOf(oldMemberId)
        );
        if (!oldMember) {
            fail("Project member not found", 404);
        }
        let replacement = null;
        if (operation === "replace") {
            replacement = await resolveMember({
                User,
                context,
                memberId: body.replacementId,
                type,
                session
            });
            const duplicate = [
                ...(project.propertyOwners || []),
                ...(project.supportSources || [])
            ].some(item =>
                idOf(item._id) ===
                idOf(replacement._id)
            );
            if (duplicate) {
                fail("Replacement member already exists");
            }
        }
        const updatedMembers = members.filter(item =>
            idOf(item._id) !== idOf(oldMemberId)
        );
        if (replacement) {
            updatedMembers.push(replacement);
        }
        project[field] = updatedMembers;
        company.markModified("projectData");
        await company.save({ session });
        await User.updateMany(
            {
                $or: [
                    { _id: oldMemberId },
                    {
                        usedBy: idOf(oldMemberId),
                        role: { $ne: "labour" }
                    }
                ],
                _id: {
                    $ne: company._id
                },
                "projectData.projectId":
                    validId(projectId)
            },
            {
                $pull: {
                    projectData: {
                        projectId: validId(projectId)
                    }
                }
            },
            { session }
        );
        if (replacement) {
            await syncMember({
                User,
                member: replacement,
                project,
                inProject: type === "owner",
                session
            });
        }
        await syncProjectInfo({
            User,
            project,
            session
        });
        return {
            success: true,
            projectId: idOf(projectId),
            answer: replacement
                ? `${oldMember.name} replaced with ${replacement.name}.`
                : `${oldMember.name} removed from ${project.projectName}.`
        };
    });
}

/* ================= VALIDATE BULK SELECTION ================= */

function validateSelection(projectIds) {
    if (
        !Array.isArray(projectIds) ||
        projectIds.length === 0 ||
        projectIds.length > 50
    ) {
        fail("Select between 1 and 50 projects");
    }
    return [
        ...new Set(projectIds.map(idOf))
    ].map(validId);
}

/* ================= BULK STATUS UPDATE ================= */

async function updateProjectStatus({User, context, body}) {
    requireAdmin(context);
    if (body.confirmed !== true) {
        fail("Status confirmation required");
    }
    if (
        !["completed", "onprogress"]
            .includes(body.status)
    ) {
        fail("Invalid project status");
    }
    const ids = validateSelection(
        body.projectIds
    );
    return transaction(async session => {
        for (const id of ids) {
            await findProject({
                User,
                context,
                projectId: idOf(id),
                session
            });
        }
        await User.updateMany(
            {
                "projectData.projectId": {
                    $in: ids
                }
            },
            {
                $set: {
                    "projectData.$[p].status":
                        body.status
                }
            },
            {
                session,
                arrayFilters: [{
                    "p.projectId": {
                        $in: ids
                    }
                }]
            }
        );
        if (body.status === "completed") {
            await User.updateMany(
                {
                    role: "labour",
                    "projectData.projectId": {
                        $in: ids
                    }
                },
                {
                    $pull: {
                        projectData: {
                            projectId: {
                                $in: ids
                            }
                        }
                    }
                },
                { session }
            );
        }
        return {
            success: true,
            answer: `${ids.length} project(s) updated to ${
                body.status === "completed"
                    ? "Completed"
                    : "On Progress"
            }.`
        };
    });
}

/* ================= BULK DELETE PROJECTS ================= */

async function deleteProjects({User, context, body}) {
    requireAdmin(context);
    if (body.confirmed !== true) {
        fail("Deletion confirmation required");
    }
    const ids = validateSelection(
        body.projectIds
    );
    return transaction(async session => {
        for (const id of ids) {
            const { project } =
                await findProject({
                    User,
                    context,
                    projectId: idOf(id),
                    session
                });
            const hasMedia =
                Boolean(project.cover) ||
                Boolean(project.materialStock?.length) ||
                Boolean(project.taskMedia?.length) ||
                [
                    "frontView",
                    "backView",
                    "leftView",
                    "rightView",
                    "ceilingView",
                    "floorView"
                ].some(view =>
                    Boolean(project.taskMedia?.[view]?.url)
                );
            if (hasMedia) {
                fail(
                    `${project.projectName} contains media or material stock. Use the existing manual project deletion feature.`
                );
            }
        }
        await User.updateMany(
            {
                role: "labour",
                "projectData.projectId": {
                    $in: ids
                }
            },
            {
                $set: {
                    "projectData.$[p].projectLabour.$[].inLabour": false
                }
            },
            {
                session,
                arrayFilters: [{
                    "p.projectId": {
                        $in: ids
                    },
                    "p.projectLabour": {
                        $exists: true
                    }
                }]
            }
        );
        await User.updateMany(
            {
                role: {
                    $ne: "labour"
                },

                "projectData.projectId": {
                    $in: ids
                }
            },
            {
                $pull: {
                    projectData: {
                        projectId: {
                            $in: ids
                        }
                    }
                }
            },
            { session }
        );
        return {
            success: true,
            answer: `${ids.length} project(s) deleted successfully.`
        };
    });
}

module.exports = {
    listProjects,
    countProjects,
    getProject,
    lookupMember,
    createProject,
    updateProject,
    updateProjectCover,
    addProjectMember,
    changeProjectMember,
    updateProjectStatus,
    deleteProjects
};