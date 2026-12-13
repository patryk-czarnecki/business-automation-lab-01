import { mock } from "node:test";

const serviceUrl = new URL("../../src/services/integrationService.js", import.meta.url);
const integration = await import(serviceUrl);

// Install before server.js imports the order services. Keep real simulator behavior.
mock.module(serviceUrl, {
  namedExports: {
    ...integration,
    sendOrderToExternalSystem(...args) {
      console.error("[PartnerSendObserver] sendOrderToExternalSystem");
      return integration.sendOrderToExternalSystem(...args);
    },
  },
});

console.error("[PartnerSendObserver] ready");
