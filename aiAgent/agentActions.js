const {
    searchNearbyLabours
} = require("./labourService");
const {
    createRecruitmentDraft,
    checkLabourReplies
} = require("./recruitmentService");
const {
    searchNearbyCompanies
} = require("./companyService");
const ACTIONS = Object.freeze({
    CHAT: "CHAT",
    SEARCH_LABOUR: "SEARCH_LABOUR",
    CONTACT_LABOUR: "CONTACT_LABOUR",
    CHECK_LABOUR_REPLIES: "CHECK_LABOUR_REPLIES",
    ASSIGN_LABOUR: "ASSIGN_LABOUR",
    SEARCH_COMPANY: "SEARCH_COMPANY",
    CONTACT_COMPANY: "CONTACT_COMPANY",
    CREATE_PROJECT: "CREATE_PROJECT",
    COUNT_PROJECTS: "COUNT_PROJECTS",
    EDIT_PROJECT: "EDIT_PROJECT",
    DELETE_PROJECT: "DELETE_PROJECT",
    ADD_PROPERTY_OWNER: "ADD_PROPERTY_OWNER",
    ADD_SUPPORT_SOURCE: "ADD_SUPPORT_SOURCE",
    UPDATE_PROJECT_STATUS: "UPDATE_PROJECT_STATUS",
    COMPANY_DETAIL: "COMPANY_DETAIL",
    COMPANY_DASHBOARD: "COMPANY_DASHBOARD",
    PROJECT_DASHBOARD: "PROJECT_DASHBOARD",
    GROUP_CHAT: "GROUP_CHAT",
    PROJECT_GROUP_CHAT: "PROJECT_GROUP_CHAT"
});

const allowedActions = new Set(
    Object.values(ACTIONS)
);

async function executeAgentAction(intent, context, User, location) {
    const action = intent.action;
    if (!allowedActions.has(action)) {
        return {
            success: true,
            answer: "Please explain what you would like me to do.",
            action: ACTIONS.CHAT,
            status: "needs_input",
            data: null
        };
    }
    switch (action) {
        case ACTIONS.CHAT:
            return {
                success: true,
                answer: intent.reply,
                action,
                status: "conversation",
                data: null
            };
        case ACTIONS.SEARCH_LABOUR: {
            const jobRole = typeof intent.params?.jobRole === "string"
                ? intent.params.jobRole.trim().slice(0, 80)
                : "";
            if (!jobRole) {
                return {
                    success: true,
                    answer: "Which job role are you looking for?",
                    action: ACTIONS.CHAT,
                    status: "needs_input",
                    data: null
                };
            }
            return await createRecruitmentDraft({
                User,
                context,
                jobRole,
                location
            });
        }
        case ACTIONS.CONTACT_LABOUR: {
            return await createRecruitmentDraft({
                User,
                context,
                jobRole: intent.params?.jobRole,
                location
            });
        }
        case ACTIONS.CHECK_LABOUR_REPLIES: {
            return await checkLabourReplies({
                User,
                context,
                recruitmentId: intent.params?.recruitmentId,
                jobRole: intent.params?.jobRole
            });
        }
        case ACTIONS.SEARCH_COMPANY: {
            const keyword = typeof intent.params?.keyword === "string"
                ? intent.params.keyword.trim().slice(0, 120)
                : "";
            const city = typeof intent.params?.city === "string"
                ? intent.params.city.trim().slice(0, 100)
                : "";
            if (!keyword) {
                return {
                    success: true,
                    answer: "Which category, product or type of company are you looking for?",
                    action: ACTIONS.CHAT,
                    status: "needs_input",
                    data: null
                };
            }
            if (city) {
                return {
                    success: true,
                    action: ACTIONS.SEARCH_COMPANY,
                    status: "select_location",
                    answer: `Please select ${city} on the map ` + `to search for ${keyword} companies.`,
                    data: {
                        keyword,
                        requestedCity: city,
                        companies: []
                    }
                };
            }
            return await searchNearbyCompanies({
                User,
                context,
                keyword,
                location
            });
        }
        case ACTIONS.COUNT_PROJECTS: {
            const result = await countProjects({
                User,
                context
            });
            return {
                success: true,
                action: ACTIONS.COUNT_PROJECTS,
                status: "completed",
                answer:
                    `You have ${result.total} projects.\n\n` +
                    `On Progress: ${result.onprogress}\n` +
                    `Completed: ${result.completed}`,
                data: result
            };
        }
        case ACTIONS.CREATE_PROJECT:
        case ACTIONS.EDIT_PROJECT:
        case ACTIONS.DELETE_PROJECT:
        case ACTIONS.ADD_PROPERTY_OWNER:
        case ACTIONS.ADD_SUPPORT_SOURCE:
        case ACTIONS.UPDATE_PROJECT_STATUS:
            return {
                success: true,
                action,
                status: "project_workflow",
                answer: intent.reply ||
                    "Let's manage your project.",
                data: {
                    field: intent.params?.field || "",
                    status:
                        intent.params?.status === "completed"
                            ? "completed"
                            : intent.params?.status === "onprogress"
                                ? "onprogress"
                                : ""
                }
            };

        case ACTIONS.ASSIGN_LABOUR:
        case ACTIONS.CONTACT_COMPANY:
        case ACTIONS.COMPANY_DETAIL:
        case ACTIONS.COMPANY_DASHBOARD:
        case ACTIONS.PROJECT_DASHBOARD:
        case ACTIONS.GROUP_CHAT:
        case ACTIONS.PROJECT_GROUP_CHAT:
            return {
                success: true,
                answer: "I understand your request. This action is not connected yet. No changes have been made.",
                action,
                status: "not_connected",
                data: null
            };
        default:
            return {
                success: false,
                answer: "Unsupported action",
                action: ACTIONS.CHAT,
                status: "unsupported",
                data: null
            };
    }
}
module.exports = {
    ACTIONS,
    executeAgentAction
};
