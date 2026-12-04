CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text NOT NULL UNIQUE, name text NOT NULL,
  password text, subject text UNIQUE, suspended boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE sessions (
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf text NOT NULL, provider text NOT NULL, expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);
CREATE TABLE organizations (
  id uuid PRIMARY KEY, name text NOT NULL, personal boolean NOT NULL DEFAULT false,
  join_code uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(), offline_allowed boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE workspace_directory (code uuid PRIMARY KEY, org_id uuid NOT NULL UNIQUE REFERENCES organizations(id) ON DELETE CASCADE);
CREATE TABLE memberships (
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner','admin','reviewer','member','viewer')),
  status text NOT NULL CHECK (status IN ('active','pending','rejected','suspended')),
  PRIMARY KEY(org_id,user_id)
);
CREATE INDEX memberships_user ON memberships(user_id,status);
CREATE TABLE invitations (
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE, email text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin','reviewer','member','viewer')),
  token_hash text NOT NULL UNIQUE, expires_at timestamptz NOT NULL,
  PRIMARY KEY(org_id,email)
);
CREATE TABLE invitation_directory (token_hash text PRIMARY KEY, org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE);
CREATE TABLE subscriptions (
  org_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  plan text NOT NULL DEFAULT 'free' CHECK (plan IN ('free','standard','premium')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','grace','cancelled','halted')),
  grace_until timestamptz, last_event bigint NOT NULL DEFAULT 0
);
CREATE TABLE billing_events (
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE, id text NOT NULL, event jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(org_id,id)
);
CREATE TABLE usage (
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE, period date NOT NULL,
  meter text NOT NULL, count integer NOT NULL CHECK(count >= 0), PRIMARY KEY(org_id,period,meter)
);
CREATE TABLE connections (
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid(), label text NOT NULL, budget_id text NOT NULL,
  accounts jsonb NOT NULL, categories jsonb NOT NULL, currency text NOT NULL, secret text NOT NULL,
  PRIMARY KEY(org_id,id)
);
CREATE TABLE imports (
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id uuid NOT NULL DEFAULT gen_random_uuid(), owner_id uuid NOT NULL REFERENCES users(id), filename text NOT NULL,
  state text NOT NULL DEFAULT 'CREATED' CHECK (state IN ('CREATED','VALIDATING','EXTRACTING','NORMALIZING','REVIEW_REQUIRED','APPROVED','IMPORTING','IMPORTED','REJECTED','FAILED','CANCELLED','PARTIALLY_IMPORTED','NEEDS_RECONCILIATION')),
  options jsonb NOT NULL, statement jsonb, receipt jsonb, error text, config jsonb, version integer NOT NULL DEFAULT 1,
  connection_id uuid, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(org_id,id), FOREIGN KEY(org_id,connection_id) REFERENCES connections(org_id,id)
);
CREATE INDEX imports_recent ON imports(org_id,created_at DESC);
CREATE TABLE work_queue (
  org_id uuid NOT NULL, import_id uuid NOT NULL, kind text NOT NULL CHECK(kind IN ('parse','commit')),
  available_at timestamptz NOT NULL DEFAULT now(), lease_until timestamptz, token uuid, attempts integer NOT NULL DEFAULT 0,
  PRIMARY KEY(org_id,import_id,kind), FOREIGN KEY(org_id,import_id) REFERENCES imports(org_id,id) ON DELETE CASCADE
);
CREATE INDEX work_queue_ready ON work_queue (available_at);
CREATE TABLE audit_events (
  org_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  id bigint GENERATED ALWAYS AS IDENTITY, actor_id uuid, action text NOT NULL, resource text,
  created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(org_id,id)
);
CREATE INDEX audit_recent ON audit_events(org_id,id DESC);

DO $rls$
DECLARE tenant_table text;
BEGIN
  FOREACH tenant_table IN ARRAY ARRAY['organizations','memberships','invitations','subscriptions','billing_events','usage','connections','imports','audit_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tenant_table);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tenant_table);
    EXECUTE format('CREATE POLICY tenant_scope ON %I USING (%I = nullif(current_setting(''ledger.org'', true), '''')::uuid)', tenant_table,
      CASE WHEN tenant_table = 'organizations' THEN 'id' ELSE 'org_id' END);
  END LOOP;
END $rls$;
CREATE POLICY own_membership ON memberships FOR SELECT USING (user_id = nullif(current_setting('ledger.user', true), '')::uuid);
CREATE POLICY member_workspace ON organizations FOR SELECT USING (
  EXISTS (SELECT 1 FROM memberships m WHERE m.org_id = organizations.id AND m.user_id = nullif(current_setting('ledger.user', true), '')::uuid AND m.status = 'active')
);
