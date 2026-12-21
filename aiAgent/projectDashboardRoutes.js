const express = require("express");
const {
    getTaskMedia,
    getProjectLabours,
    getProjectEmployees,
    removeProjectEmployee,
    getProjectStock,
    getProjectInfo
} = require("./projectDashboardService");
const {
    updateTaskInteraction,
    saveTaskMedia
} = require("./projectTaskService");
const {
    getDashboardProject,
    VIEWS
} = require("./projectDashboardService");
const {
    uploadProjectMedia,
    deleteProjectMedia
} = require("./projectMediaUpload");
const {
    listProjects,
    updateProjectCover
} = require("./projectService");
const {
    uploadProjectCover
} = require("./projectCoverUpload");
const {
    getWritableDashboardProject
} = require("./projectDashboardService");
const {
    requestStockReorder
} = require("./projectStockService");
const {
    updateLabourAttendance,
    removeProjectLabour,
    transferProjectLabour
} = require("./projectLabourService");
const {
    improveProjectMessage
} = require("./messageImprovementService");
const {
    getProjectActivity,
    getRecentAssignment
} = require("./projectActivityService");

module.exports = function createProjectDashboardRoutes({
    User,
    verifyToken,
    verifyAgentAccess
}) {
    const router = express.Router();
    router.use(
        verifyToken,
        verifyAgentAccess
    );
    const handle = callback => async (req, res) => {
        res.setHeader(
            "Cache-Control",
            "no-store"
        );
        try {
            const result = await callback({
                User,
                context: req.agentContext,
                projectId: req.params.projectId,
                body: req.body || {}
            });
            return res.json(result);
        } catch (error) {
            console.error("AI Project Dashboard:", error.name, error.message);
            return res.status(error.status || 500).json({
                success: false,
                message: error.status
                    ? error.message
                    : "Project dashboard operation failed."
            });
        }
    };

    /* ================= PROJECT LIST ================= */

    router.get(
        "/projects",
        handle(listProjects)
    );

    /* ================= PROJECT ACTIVITY ================= */

    router.get("/activity", handle(async args => ({
        success: true,
        responses: await getProjectActivity(args)
    })));

    /* ================= RECENT ASSIGNMENT ================= */

    router.get(
        "/recent-assignment",
        handle(getRecentAssignment)
    );

    /* ================= TASK ================= */

    router.get(
        "/:projectId/tasks",
        handle(getTaskMedia)
    );

    router.post(
        "/:projectId/tasks/interaction",
        handle(updateTaskInteraction)
    );

    /* ================= TASK MEDIA UPLOAD ================= */

    router.post("/:projectId/tasks/:viewName/upload",
        async (req, res, next) => {
            try {
                if (!VIEWS.includes(req.params.viewName)) {
                    return res.status(400).json({
                        success: false,
                        message: "Invalid task view"
                    });
                }
                await getWritableDashboardProject({
                    User,
                    context: req.agentContext,
                    projectId: req.params.projectId
                });
                next();
            } catch (error) {
                return res.status(error.status || 500).json({
                    success: false,
                    message: error.status
                        ? error.message
                        : "Project access validation failed"
                });
            }
        },
        (req, res, next) => {
            uploadProjectMedia.single("task")(
                req,
                res,
                error => {
                    if (error) {
                        return res.status(400).json({
                            success: false,
                            message: error.message
                        });
                    }
                    next();
                }
            );
        },
        async (req, res) => {
            try {
                const result = await saveTaskMedia({
                    User,
                    context: req.agentContext,
                    projectId: req.params.projectId,
                    body: {
                        ...req.body,
                        viewName: req.params.viewName
                    },
                    file: req.file
                });
                return res.json(result);
            } catch (error) {
                console.error("AI task upload failed:", error.message);
                if (req.file?.key && error.status < 500) {
                    try {
                        await deleteProjectMedia(req.file.key);
                    } catch (cleanupError) {
                        console.error(cleanupError.message);
                    }
                }
                return res.status(error.status || 500).json({
                    success: false,
                    message: error.status
                        ? error.message
                        : "Task upload failed"
                });
            }
        }
    );

    /* ================= LABOURS ================= */

    router.get(
        "/:projectId/labours",
        handle(getProjectLabours)
    );

    router.post(
        "/:projectId/labours/attendance",
        handle(args =>
            updateLabourAttendance({
                ...args,
                body: {
                    ...args.body,
                    mode: "manual"
                }
            })
        )
    );
    
    router.post(
        "/:projectId/labours/attendance/qr",
        handle(args =>
            updateLabourAttendance({
                ...args,
                body: {
                    ...args.body,
                    mode: "qr"
                }
            })
        )
    );

    router.post(
        "/:projectId/labours/remove",
        handle(removeProjectLabour)
    );

    router.post(
        "/:projectId/labours/transfer",
        handle(transferProjectLabour)
    );

    /* ================= EMPLOYEES ================= */

    router.get(
        "/:projectId/employees",
        handle(getProjectEmployees)
    );

    router.post(
        "/:projectId/employees/remove",
        handle(removeProjectEmployee)
    );

    /* ================= STOCK ================= */

    router.get(
        "/:projectId/stock",
        handle(getProjectStock)
    );
    router.post(
        "/:projectId/stock/reorder",
        handle(requestStockReorder)
    );

    /* ================= INFO ================= */

    router.get(
        "/:projectId/info",
        handle(getProjectInfo)
    );

    /* ================= PROJECT COVER UPLOAD ================= */

    router.post("/:projectId/info/cover", async (req, res, next) => {
        try {
            const context = req.agentContext;
            const subRole = String(context.subRole || "")
                .toLowerCase()
                .replace(/\s/g, "");
            if (
                context.role !== "company" &&
                !["superadmin", "admin"]
                .includes(subRole)
            ) {
                return res.status(403).json({
                    success: false,
                    message: "Administrator permission required"
                });
            }
            await getWritableDashboardProject({
                User,
                context,
                projectId: req.params.projectId
            });
            next();
        } catch (error) {
            return res.status(error.status || 500).json({
                success: false,
                message: error.status
                    ? error.message
                    : "Project validation failed"
            });
        }
    },
    (req, res, next) => {uploadProjectCover
        .single("cover")(
            req,
            res,
            error => {
                if (error) {
                    return res.status(400).json({
                        success: false,
                        message: error.message
                    });
                }
                next();
            }
        );
    },
    async (req, res) => {
        try {
            const result = await updateProjectCover({
                User,
                context: req.agentContext,
                projectId: req.params.projectId,
                body: req.body || {},
                file: req.file
            });
            return res.json(result);
        } catch (error) {
            if (
                req.file?.key &&
                error.status >= 400 &&
                error.status < 500
            ) {
                try {
                    await deleteProjectMedia(req.file.key);
                } catch (cleanupError) {
                    console.error(cleanupError.message);
                }
            }
            return res.status(error.status || 500).json({
                success: false,
                message: error.status
                    ? error.message
                    : "Cover update failed"
            });
        }
    });
    /* ================= IMPROVE GROUP MESSAGE ================= */

    router.post(
        "/messages/improve",
        handle(improveProjectMessage)
    );

    return router;
};