const express = require("express");
const {
    listProjects,
    countProjects,
    getProject,
    lookupMember,
    createProject,
    updateProject,
    addProjectMember,
    changeProjectMember,
    updateProjectStatus,
    deleteProjects
} = require("./projectService");
module.exports = function createProjectRoutes({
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
                projectId: req.params.id,
                body: req.body || {}
            });
            return res.json(result);
        } catch (error) {
            console.error("AI Project API:", error.name);
            return res.status(error.status || 500).json({
                success: false,
                message: error.status
                    ? error.message
                    : "Project operation failed"
            });
        }
    };

    /* ================= LIST ================= */

    router.get(
        "/",
        handle(listProjects)
    );

    /* ================= COUNT ================= */

    router.get(
        "/count",
        handle(countProjects)
    );

    /* ================= MEMBER LOOKUP ================= */

    router.post("/lookup-member", handle(args =>
        lookupMember({
            ...args,
            phone: args.body.phone,
            type: args.body.type
        })
    ));

    /* ================= CREATE ================= */

    router.post(
        "/create",
        handle(createProject)
    );

    /* ================= BULK DELETE ================= */

    router.post(
        "/bulk-delete",
        handle(deleteProjects)
    );

    /* ================= BULK STATUS ================= */

    router.post(
        "/bulk-status",
        handle(updateProjectStatus)
    );

    /* ================= PROJECT DETAILS ================= */

    router.get(
        "/:id",
        handle(getProject)
    );

    /* ================= EDIT ================= */

    router.patch(
        "/:id",
        handle(updateProject)
    );

    /* ================= ADD PROPERTY OWNER ================= */

    router.post(
        "/:id/property-owners",
        handle(args =>
            addProjectMember({
                ...args,
                memberId: args.body.memberId,
                confirmed: args.body.confirmed,
                type: "owner"
            })
        )
    );

    /* ================= ADD SUPPORT SOURCE ================= */

    router.post(
        "/:id/support-sources",
        handle(args =>
            addProjectMember({
                ...args,
                memberId: args.body.memberId,
                confirmed: args.body.confirmed,
                type: "support"
            })
        )
    );
    
    /* ================= CHANGE PROJECT MEMBER ================= */

    router.post(
        "/:id/members/change",
        handle(changeProjectMember)
    );
    return router;
};