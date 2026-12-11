const {
    searchNearbyLabours
} = require("./labourService");
const {
    createRecruitmentDraft,
    checkLabourReplies
} = require("./recruitmentService");
const ACTIONS = Object.freeze({
    CHAT: "CHAT",
    SEARCH_LABOUR: "SEARCH_LABOUR",
    CONTACT_LABOUR: "CONTACT_LABOUR",
    CHECK_LABOUR_REPLIES: "CHECK_LABOUR_REPLIES",
    ASSIGN_LABOUR: "ASSIGN_LABOUR",
    SEARCH_COMPANY: "SEARCH_COMPANY",
    CONTACT_COMPANY: "CONTACT_COMPANY",
    CREATE_PROJECT: "CREATE_PROJECT",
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
        case ACTIONS.ASSIGN_LABOUR:
        case ACTIONS.SEARCH_COMPANY:
        case ACTIONS.CONTACT_COMPANY:
        case ACTIONS.CREATE_PROJECT:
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
