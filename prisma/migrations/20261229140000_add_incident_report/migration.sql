-- Incident Reporting & CAPA module (CLAUDE.md §4.6): tenant-scoped + branch-scoped
-- incident register with activity history and url-based attachments.

-- AlterEnum: new audit module for incident writes.
ALTER TYPE "AuditModule" ADD VALUE IF NOT EXISTS 'INCIDENT_REPORT';

-- CreateTable: incidents
CREATE TABLE "incidents" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "branch_id" TEXT,
    "ref" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "priority" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'Open',
    "branch" TEXT,
    "department" TEXT,
    "department_id" TEXT,
    "category" TEXT,
    "category_id" TEXT,
    "subcategory" TEXT,
    "subcategory_id" TEXT,
    "reporter_person_id" TEXT,
    "reporter_name" TEXT NOT NULL,
    "assigned_to_person_id" TEXT,
    "assigned_to_name" TEXT,
    "incident_at" TIMESTAMP(3),
    "description" TEXT NOT NULL,
    "immediate_action" TEXT,
    "root_cause" TEXT,
    "corrective_action" TEXT,
    "preventive_action" TEXT,
    "resolved_at" TIMESTAMP(3),
    "resolved_by_person_id" TEXT,
    "resolved_by_name" TEXT,
    "closed_at" TIMESTAMP(3),
    "closed_by_name" TEXT,
    "deleted_by_name" TEXT,
    "delete_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    "deleted_at" TIMESTAMP(3),

    CONSTRAINT "incidents_pkey" PRIMARY KEY ("id")
);

-- CreateTable: incident_history
CREATE TABLE "incident_history" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "incident_id" TEXT NOT NULL,
    "from_status" TEXT,
    "to_status" TEXT NOT NULL,
    "comment" TEXT NOT NULL,
    "by_person_id" TEXT,
    "by_name" TEXT NOT NULL,
    "reassigned_to_person_id" TEXT,
    "reassigned_to_name" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "incident_history_pkey" PRIMARY KEY ("id")
);

-- CreateTable: incident_attachments
CREATE TABLE "incident_attachments" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "incident_id" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "file_name" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "uploaded_by_person_id" TEXT,
    "uploaded_by_name" TEXT NOT NULL,
    "history_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "incident_attachments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex: incidents
CREATE UNIQUE INDEX "incidents_tenant_id_ref_key" ON "incidents"("tenant_id", "ref");
CREATE INDEX "incidents_tenant_id_idx" ON "incidents"("tenant_id");
CREATE INDEX "incidents_branch_id_idx" ON "incidents"("branch_id");
CREATE INDEX "incidents_status_idx" ON "incidents"("status");
CREATE INDEX "incidents_created_at_idx" ON "incidents"("created_at");
CREATE INDEX "incidents_assigned_to_person_id_idx" ON "incidents"("assigned_to_person_id");
CREATE INDEX "incidents_resolved_at_idx" ON "incidents"("resolved_at");
CREATE INDEX "incidents_deleted_at_idx" ON "incidents"("deleted_at");

-- CreateIndex: incident_history
CREATE INDEX "incident_history_incident_id_idx" ON "incident_history"("incident_id");
CREATE INDEX "incident_history_tenant_id_idx" ON "incident_history"("tenant_id");

-- CreateIndex: incident_attachments
CREATE INDEX "incident_attachments_incident_id_idx" ON "incident_attachments"("incident_id");
CREATE INDEX "incident_attachments_history_id_idx" ON "incident_attachments"("history_id");
CREATE INDEX "incident_attachments_tenant_id_idx" ON "incident_attachments"("tenant_id");

-- AddForeignKey
ALTER TABLE "incident_history" ADD CONSTRAINT "incident_history_incident_id_fkey" FOREIGN KEY ("incident_id") REFERENCES "incidents"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "incident_attachments" ADD CONSTRAINT "incident_attachments_incident_id_fkey" FOREIGN KEY ("incident_id") REFERENCES "incidents"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Row-Level Security (CLAUDE.md §4.3) — mirrors prisma/rls.sql.
ALTER TABLE "incidents" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "incidents" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS incidents_tenant_isolation ON "incidents";
CREATE POLICY incidents_tenant_isolation ON "incidents"
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE "incident_history" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "incident_history" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS incident_history_tenant_isolation ON "incident_history";
CREATE POLICY incident_history_tenant_isolation ON "incident_history"
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());

ALTER TABLE "incident_attachments" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "incident_attachments" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS incident_attachments_tenant_isolation ON "incident_attachments";
CREATE POLICY incident_attachments_tenant_isolation ON "incident_attachments"
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
