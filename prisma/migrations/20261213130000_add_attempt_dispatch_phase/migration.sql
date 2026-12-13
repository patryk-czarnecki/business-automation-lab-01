CREATE TYPE "IntegrationDispatchPhase" AS ENUM ('PREPARED', 'DISPATCHING');

ALTER TABLE "integration_attempts"
    ADD COLUMN "dispatchPhase" "IntegrationDispatchPhase";
