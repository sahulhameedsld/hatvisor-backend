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
const {
    countProjects
} = require("./projectService");

const ACTIONS = Object.freeze({
    CHAT: "CHAT",
    PROFILE_THEME: "PROFILE_THEME",
    PROFILE_INBOX: "PROFILE_INBOX",
    MANUAL_HELP: "MANUAL_HELP",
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
        /* ================= PROFILE DASHBOARD THEME ================= */
        case ACTIONS.PROFILE_THEME: if (context.role !== "company") {
            return {
                success: true,
                action: ACTIONS.CHAT,
                status: "conversation",
                answer: "Only the company owner can change dashboard header colours.",
                data: null
            };
        }
        return {
            success: true,
            action,
            status: "profile_workflow",
            answer: "Select and preview the dashboard header colours.",
            data: {
                target:
                    intent.params?.target === "project"
                        ? "project"
                        : "company",
                projectName:
                    String(intent.params?.projectName || "").slice(0, 200)
            }
        };
        /* ================= PERSONAL INBOX ================= */
        case ACTIONS.PROFILE_INBOX: return {
            success: true,
            action,
            status: "profile_workflow",
            answer: "I will show your unread personal messages.",
            data: {
                period:
                    intent.params?.period === "today"
                        ? "today"
                        : "all",
                instruction:
                    String(intent.params?.instruction || "").slice(0, 2000)
            }
        };
        case ACTIONS.CHAT: return {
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
            answer: intent.reply || "Let's manage your project.",
            data: {
                field: intent.params?.field || "",
                status: intent.params?.status === "completed"
                    ? "completed"
                    : intent.params?.status === "onprogress"
                        ? "onprogress"
                        : ""
            }
        };

        case ACTIONS.PROJECT_DASHBOARD: {
            const allowedTabs = [
                "tasks",
                "labours",
                "employees",
                "stock",
                "info"
            ];
            const tab = allowedTabs.includes(intent.params?.tab)
                ? intent.params.tab
                : "tasks";
            return {
                success: true,
                action: ACTIONS.PROJECT_DASHBOARD,
                status: "project_dashboard_workflow",
                answer: intent.reply || "Please select a project.",
                data: {
                    tab,
                    recentAssignment:
                        intent.params?.recentAssignment === true,
                    operation:
                        String(
                            intent.params?.operation || "list"
                        ).slice(0, 50),
                    projectName:
                        String(
                            intent.params?.projectName || ""
                        ).slice(0, 200),
                    labourName:
                        String(
                            intent.params?.labourName || ""
                        ).slice(0, 100),
                    phone:
                        String(
                            intent.params?.phone || ""
                        ).slice(0, 20),
                    materialName:
                        String(
                            intent.params?.materialName || ""
                        ).slice(0, 200),
                    destinationProjectName:
                        String(
                            intent.params?.destinationProjectName || ""
                        ).slice(0, 200)
                }
            };
        }

        /* ================= PROJECT GROUP CHAT ================= */

        case ACTIONS.PROJECT_GROUP_CHAT: {
            return {
                success: true,
                action: ACTIONS.PROJECT_GROUP_CHAT,
                status: "project_group_chat_workflow",
                answer: intent.reply || "Select a project to send your message.",
                data: {
                    projectName:
                        String(
                            intent.params?.projectName || ""
                        ).slice(0, 200),

                    message:
                        String(
                            intent.params?.message || ""
                        ).slice(0, 10000)
                }
            };
        }

        /* ================= EXISTING ACTIONS ================= */

        case ACTIONS.ASSIGN_LABOUR:
        case ACTIONS.CONTACT_COMPANY:
        case ACTIONS.COMPANY_DETAIL:
        case ACTIONS.COMPANY_DASHBOARD:
        case ACTIONS.GROUP_CHAT:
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
