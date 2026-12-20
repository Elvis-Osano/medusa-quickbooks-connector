import type { MedusaContainer } from "@medusajs/framework/types";
import {
  createStep,
  createWorkflow,
  StepResponse,
  WorkflowResponse,
} from "@medusajs/framework/workflows-sdk";

import { QUICKBOOKS_MODULE } from "../modules/quickbooks";
import type QuickbooksModuleService from "../modules/quickbooks/service";

type UpdateQuickbooksSettingsInput = Parameters<
  QuickbooksModuleService["upsertSettings"]
>[0];

const updateQuickbooksSettingsStep = createStep(
  "update-quickbooks-settings",
  async (
    input: UpdateQuickbooksSettingsInput,
    { container }: { container: MedusaContainer },
  ) => {
    const quickbooks =
      container.resolve<QuickbooksModuleService>(QUICKBOOKS_MODULE);
    const settings = await quickbooks.upsertSettings(input);

    return new StepResponse(settings);
  },
);

export const updateQuickbooksSettingsWorkflow = createWorkflow(
  "update-quickbooks-settings",
  (input: UpdateQuickbooksSettingsInput) => {
    const settings = updateQuickbooksSettingsStep(input);
    return new WorkflowResponse(settings);
  },
);

export default updateQuickbooksSettingsWorkflow;
