import {
  validatePageMapInput,
  validateRunCommandInput,
  validateRunPromptInput,
  validateStartSessionInput,
  validateStopSessionInput,
} from "./core/validation.mjs";
import { createFirecrawlAdapter } from "./providers/firecrawl/adapter.mjs";

export function createBrowsey(options = {}) {
  const adapter = options.adapter ?? createFirecrawlAdapter(options.firecrawl ?? options);
  return new BrowseyClient(adapter);
}

export class BrowseyClient {
  #adapter;

  constructor(adapter) {
    if (!adapter || typeof adapter !== "object") {
      throw new TypeError("BrowseyClient requires a provider adapter.");
    }
    this.#adapter = adapter;
  }

  capabilities() {
    return this.#adapter.capabilities();
  }

  start_session(input = {}, context = {}) {
    const validation = validateStartSessionInput(input, context);
    if (!validation.ok) return validation.receipt;
    return this.#adapter.start_session(validation.input, context);
  }

  run_prompt(input = {}, context = {}) {
    const validation = validateRunPromptInput(input, context);
    if (!validation.ok) return validation.receipt;
    return this.#adapter.run_prompt(validation.input, context);
  }

  run_command(input = {}, context = {}) {
    const validation = validateRunCommandInput(input, context);
    if (!validation.ok) return validation.receipt;
    if (validation.input.command === "page_map") {
      return this.page_map(input, context);
    }
    return this.#adapter.run_command(validation.input, context);
  }

  page_map(input = {}, context = {}) {
    const validation = validatePageMapInput(input, context);
    if (!validation.ok) return validation.receipt;
    return this.#adapter.page_map(validation.input, context);
  }

  stop_session(input = {}, context = {}) {
    const validation = validateStopSessionInput(input, context);
    if (!validation.ok) return validation.receipt;
    return this.#adapter.stop_session(validation.input, context);
  }
}
