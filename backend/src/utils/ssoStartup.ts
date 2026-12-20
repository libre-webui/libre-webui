/*
 * Libre WebUI
 * Copyright (C) 2025 Kroonen AI, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at:
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

export const getSsoStartupMessages = (providers: {
  github: boolean;
  huggingFace: boolean;
  oidc: boolean;
}): string[] => {
  const messages: string[] = [];
  if (providers.github) messages.push('GitHub OAuth configured and ready');
  if (providers.huggingFace) {
    messages.push('Hugging Face OAuth configured and ready');
  }
  if (providers.oidc) messages.push('OIDC configured');
  return messages.length > 0
    ? ['SSO configuration:', ...messages]
    : ['No SSO providers configured (optional)'];
};
