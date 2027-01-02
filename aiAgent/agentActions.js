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
const {
    getEmployeeOverview
} = require("./companyEmployeeRoutes");
const {
    prepareEnterpriseAction
} = require("./companyEnterpriseRoutes");
const {
    prepareInventoryAction
} = require("./companyInventoryRoutes");

const ACTIONS = Object.freeze({
    CHAT: "CHAT",
    SAVED_FEED: "SAVED_FEED",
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
        /* ================= PERSONAL INBOX MANUAL GUIDANCE ================= */
        case ACTIONS.PROFILE_INBOX:
            return {
                success: true,
                action: ACTIONS.CHAT,
                status: "manual_help",
                answer:
                    "Personal messages are managed manually. " +
                    "Open Profile and tap the chat icon to view your inbox. " +
                    "A red dot indicates unread messages.",
                data: null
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

        /* ================= COMPANY GROUP CHAT ================= */

        case ACTIONS.GROUP_CHAT: {
            if (intent.params?.operation === "unread" || intent.params?.operation === "read") {
                return {
                    success: true,
                    action: ACTIONS.CHAT,
                    status: "conversation",
                    answer:
                        "Unread company group messages are shown " +
                        "in the AI notification alert. " +
                        "Open Company Dashboard Group Chat " +
                        "to read the messages.",
                    data: null
                };
            }
            return {
                success: true,
                action: ACTIONS.GROUP_CHAT,
                status: "company_group_chat_workflow",
                answer: "Review your company group message before sending.",
                data: {
                    companyId: context.companyId,
                    companyName: context.companyName,
                    message: String(intent.params?.message || "").slice(0, 10000)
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
                    projectName: String(intent.params?.projectName || "").slice(0, 200),
                    message: String(intent.params?.message || "").slice(0, 10000)
                }
            };
        }

        /* ================= SAVED FEED ================= */

        case ACTIONS.SAVED_FEED:
        return {
            success: true,
            action,
            status: "home_workflow",
            answer: intent.params?.all === true
                ? "Review your saved posts before removing all of them."
                : "I will show your saved posts. Select the correct one to unsave.",
            data: {
                all: intent.params?.all === true,
                query: String(intent.params?.query || "").slice(0, 300)
            }
        };

        /* ================= COMPANY DETAIL ================= */

        case ACTIONS.COMPANY_DETAIL: {
            if (context.role !== "company") {
                return {
                    success: true,
                    action: ACTIONS.CHAT,
                    status: "conversation",
                    answer: "Company Detail AI changes require the company owner.",
                    data: null
                };
            }
            const p = intent.params || {};
            const ops = [
                "overview",
                "field",
                "product_create",
                "product_edit",
                "product_delete",
                "employee_chat"
            ];
            const fields = [
                "companyName",
                "companyLogo",
                "companyCover",
                "companyLocation",
                "aboutCompany",
                "companyPhone",
                "category",
                "tag"
            ];
            if (p.operation === "field" && !fields.includes(p.field)) {
                return {
                    success: true,
                    action: ACTIONS.CHAT,
                    status: "conversation",
                    answer: "This field cannot be edited through AI.",
                    data: null
                };
            }
            return {
                success: true,
                action,
                status: "home_workflow",
                answer: "Please review your company details.",
                data: {
                    operation: ops.includes(p.operation)
                        ? p.operation
                        : "overview",
                    field: fields.includes(p.field)
                        ? p.field
                        : "",
                    query: String(p.query || "").slice(0, 200),
                    value: String(p.value ?? "").slice(0, 270),
                    productName: String(p.productName || "").slice(0, 160),
                    price: String(p.price ?? "").slice(0, 32),
                    types: Array.isArray(p.types)
                        ? p.types.filter(
                            t => [
                                "Construction material",
                                "Labour tool"
                            ].includes(t)
                        )
                        : [],
                    message: String(p.message || "").slice(0, 2000)
                }
            };
        }

        /* ================= COMPANY LABOUR WORKFLOW ================= */

        case ACTIONS.COMPANY_DASHBOARD: {
            const p = intent.params || {};
            /* ================= COMPANY INVENTORY ================= */
            if (p.tab === "inventory") {
                return await prepareInventoryAction({
                    User,
                    context,
                    params: p
                });
            }
            /* ================= EMPLOYEE MODULE VALIDATION ================= */
            if (p.tab === "employees") {
                const owner = await User.findById(context.companyId)
                .select("dashboardSettings.modules.employees")
                .lean();
                if (!owner) {
                    return {
                        success: true,
                        action: "CHAT",
                        status: "manual_help",
                        answer: "Company not found.",
                        data: null
                    };
                }
                if (owner.dashboardSettings?.modules?.employees === false) {
                    return {
                        success: true,
                        action: "CHAT",
                        status: "manual_help",
                        answer:
                            "Employees module is disabled. " +
                            "Open Profile > Settings > Company Dashboard Settings > Modules Control. " +
                            "Enable Employees and tap Save Dashboard Settings. " +
                            "Only the company owner can change this setting.",
                        data: null
                    };
                }
            }
            /* ================= COMPANY ENTERPRISE ================= */
            if (p.tab === "enterprise") {
                return await prepareEnterpriseAction({
                    User,
                    context,
                    params: p
                });
            }
            /* ================= COMPANY EMPLOYEES ================= */
            if (p.tab === "employees") {
                const ops = [
                    "overview",
                    "find",
                    "create",
                    "onboard",
                    "edit",
                    "status",
                    "balance",
                    "apply_leave",
                    "chat"
                ];
                const operation = ops.includes(p.operation)
                    ? p.operation
                    : "overview";
                const str = (v, n) => typeof v === "string" ? v.trim().slice(0, n) : "";
                const iso = v => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)
                    ? v : "";
                const data = {
                    operation,
                    query: str(p.query, 120),
                    phone: str(p.phone, 20),
                    self: p.self === true,
                    date: iso(p.date),
                    start: iso(p.start),
                    end: iso(p.end),
                    leaveType: [
                        "sick",
                        "casual",
                        "general"
                    ].includes(p.leaveType)
                        ? p.leaveType
                        : "",
                    category: [
                        "Leave",
                        "Half Day",
                        "Meeting",
                        "Permission",
                        "On Duty"
                    ].includes(p.category)
                        ? p.category
                        : "Leave",
                    reason: str(p.reason, 1000),
                    message: str(p.message, 4000)
                };
                const report = await getEmployeeOverview({
                    User,
                    context,
                    date: data.date || undefined
                });
                const q = (data.phone || data.query).toLowerCase();
                const matches = report.rows.filter(w =>
                    data.self
                        ? w.self
                        : q
                            ? [
                                w.name,
                                w.phone,
                                w.designation,
                                w.subRole
                            ].some(v =>
                                String(v || "").toLowerCase().includes(q)
                            )
                            : operation === "balance"
                                ? w.self : false
                );
                const c = report.counts;
                let answer = "Review the employee and approve any changes.";
                if ([
                    "overview",
                    "find",
                    "status",
                    "balance",
                    "chat"
                ].includes(operation)) {
                    if (matches.length === 1) {
                        const w = matches[0];
                        answer =
                            w.name + " — " +
                            w.status + " on " +
                            report.date + ".";
                        if (w.currentLeave) {
                            answer +=
                                " " + w.currentLeave.status +
                                ": " + w.currentLeave.start +
                                " to " + w.currentLeave.end +
                                " (" + w.currentLeave.duration +
                                " day(s)).";
                        }
                        if (operation === "balance" && w.canLeave) {
                            answer +=
                                " Sick remaining: " +
                                w.sick.remaining +
                                "; Casual remaining: " +
                                w.casual.remaining + ".";
                        }
                        if (operation === "chat") {
                            answer +=
                                " Review the message before sending.";
                        }
                    } else if (q || data.self) {
                        answer = matches.length
                            ? "Multiple matches. Choose the correct employee."
                            : "No matching active company employee.";
                    } else {
                        answer =
                            "Employees: " + report.employees +
                            " (including owner: " + report.total + "). On " +
                            report.date + ": Present " + c.present +
                            ", General Leave " + c.general +
                            ", Sick Leave " + c.sick +
                            ", Casual Leave " + c.casual +
                            ", Week off " + c.weekOff +
                            ", Other work status " + c.other + ".";
                        if (operation === "chat") {
                            answer += " Choose an employee to message.";
                        }
                    }
                } else if (
                    ["create", "onboard", "edit"].includes(operation) &&
                    !report.canManage
                ) {
                    answer = "Employee management permission required.";
                }
                return {
                    success: true,
                    action,
                    status: "company_employee_workflow",
                    answer,
                    data: {
                        ...data,
                        date: report.date
                    }
                };
            }

            /* ================= EXISTING COMPANY LABOUR ================= */

            if (p.tab !== "labours") {
                return {
                    success: true,
                    action,
                    status: "not_connected",
                    answer: "Company Dashboard Labour, Employees, Enterprise and Inventory are connected now.",
                    data: null
                };
            }
            if (
                context.role !== "company" &&
                ![
                    "superadmin",
                    "admin",
                    "inventorymanager"
                ].includes(context.subRole)
            ) {
                return {
                    success: true,
                    action: ACTIONS.CHAT,
                    status: "conversation",
                    answer: "Company labour management permission required.",
                    data: null
                };
            }
            const ops = [
                "overview",
                "create",
                "assign",
                "available",
                "attendance",
                "overtime",
                "payment"
            ];
            return {
                success: true,
                action,
                status: "company_labour_workflow",
                answer: "Review company labour details and confirm any changes.",
                data: {
                    operation: ops.includes(p.operation)
                        ? p.operation
                        : "overview",
                    phone:
                        typeof p.phone === "string" &&
                        /^\+?\d{10,15}$/.test(p.phone)
                            ? p.phone
                            : "",
                    projectName: String(p.projectName || "").slice(0, 200),
                    target:
                        ["project", "enterprise"].includes(p.target)
                            ? p.target
                            : "",
                    attendanceAction:
                        [
                            "IN",
                            "OUT",
                            "OT_START",
                            "OT_STOP"
                        ].includes(p.attendanceAction)
                            ? p.attendanceAction
                            : "",
                    start:
                        /^\d{4}-\d{2}-\d{2}$/.test(p.start || "")
                            ? p.start
                            : "",
                    end:
                        /^\d{4}-\d{2}-\d{2}$/.test(p.end || "")
                            ? p.end
                            : ""
                }
            };
        }

        /* ================= EXISTING ACTIONS ================= */

        case ACTIONS.ASSIGN_LABOUR:
        case ACTIONS.CONTACT_COMPANY:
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
