const mongoose = require("mongoose");
function supportError(message, status = 400) {
    const error = new Error(message);
    error.status = status;
    return error;
}
function getProjectId(project) {
    return String(
        project.projectId || project._id
    );
}

/* ================= GET PERMITTED PROJECTS ================= */

async function getSupportProjects({User, context}) {
    const company = await User.findById(context.companyId)
        .select("projectData")
        .lean();
    if (!company) {
        throw supportError("Company not found", 404);
    }
    let projects = (company.projectData || [])
        .filter(project =>
            project.inProject === true &&
            project.status === "onprogress"
        );
    if (context.role !== "company") {
        const employee = await User.findById(
            context.userId
        )
            .select("projectData")
            .lean();
        const allowedIds = new Set(
            (employee?.projectData || [])
                .filter(project =>
                    project.inProject === true
                )
                .map(getProjectId)
        );
        projects = projects.filter(project =>
            allowedIds.has(getProjectId(project))
        );
    }
    return {
        success: true,
        projects: projects.map(project => ({
            projectId: getProjectId(project),
            projectName: project.projectName
        }))
    };
}

/* ================= ADD SUPPORT SOURCE ================= */

async function addCompanySupportSource({ User, context, body }) {
    if (body?.confirmed !== true) {
        throw supportError("Confirmation is required");
    }
    const { projectId, companyId } = body;
    if (!mongoose.isValidObjectId(projectId) || !mongoose.isValidObjectId(companyId)) {
        throw supportError("Invalid project or company");
    }
    if (String(companyId) === context.companyId) {
        throw supportError("Cannot add your own company as a support source");
    }
    const session = await mongoose.startSession();
    let result;
    try {
        await session.withTransaction(async () => {
            const owner = await User.findOne({
                _id: context.companyId,
                role: "company"
            }).session(session);
            if (!owner) {
                throw supportError("Company not found", 404);
            }
            const project = owner.projectData.find(
                item =>
                    getProjectId(item) ===
                    String(projectId) &&
                    item.inProject === true &&
                    item.status === "onprogress"
            );
            if (!project) {
                throw supportError("Project not found or inactive", 404);
            }

            /* EMPLOYEE PROJECT ACCESS */

            if (context.role !== "company") {
                const employee = await User.findById(context.userId).session(session);
                const allowed = employee?.projectData?.some(
                    item => getProjectId(item) === String(projectId) && item.inProject === true
                );
                if (!allowed) {
                    throw supportError("Project access denied", 403);
                }
            }
            const supportCompany =
                await User.findOne({
                    _id: companyId,
                    role: "company"
                }).session(session);
            if (!supportCompany) {
                throw supportError("Support company not found", 404);
            }
            const alreadyAdded =
                (project.supportSources || []).some(
                    item =>
                        String(item._id) ===
                        String(companyId)
                );
            if (alreadyAdded) {
                result = {
                    success: true,
                    alreadyAdded: true,
                    answer:
                        `${supportCompany.companyName} ` +
                        `is already a support source for ` +
                        `${project.projectName}.`
                };
                return;
            }
            const support = {
                _id: supportCompany._id,
                name: supportCompany.companyName,
                phone: supportCompany.companyPhone || supportCompany.phone || "",
                logo: supportCompany.companyLogo || "",
                role: "company",
                inProject: false,
                inLabour: false
            };
            project.supportSources = [
                ...(project.supportSources || []),
                support
            ];
            owner.markModified("projectData");
            await owner.save({ session });

            /* CREATE SUPPORT COMPANY PROJECT REFERENCE */

            const existingProject = supportCompany.projectData.find(
                item => getProjectId(item) === String(projectId)
            );
            if (!existingProject) {
                supportCompany.projectData.push({
                    _id: project._id,
                    projectId: project.projectId || project._id,
                    projectName: project.projectName,
                    cover: project.cover,
                    propertyDetails: project.propertyDetails,
                    propertyOwners: project.propertyOwners || [],
                    supportSources: project.supportSources,
                    taskMedia: project.taskMedia || [],
                    status: project.status,
                    inProject: false
                });
            } else {
                existingProject.supportSources = project.supportSources;
            }
            supportCompany.markModified("projectData");
            await supportCompany.save({
                session
            });

            /* SYNC EXISTING PROJECT REFERENCES */

            await User.updateMany(
                {
                    _id: {
                        $nin: [
                            owner._id,
                            supportCompany._id
                        ]
                    },
                    "projectData.projectId": project.projectId || project._id
                },
                {
                    $set: {
                        "projectData.$[item].supportSources": project.supportSources
                    }
                },
                {
                    arrayFilters: [{
                        "item.projectId": project.projectId || project._id
                    }],
                    session
                }
            );
            result = {
                success: true,
                answer:
                    `${supportCompany.companyName} ` +
                    `has been added as a support source ` +
                    `for ${project.projectName}.`,
                data: {
                    companyId: String(companyId),
                    projectId: String(projectId),
                    projectName: project.projectName
                }
            };
        });
        return result;
    } finally {
        await session.endSession();
    }
}

module.exports = {
    getSupportProjects,
    addCompanySupportSource
};