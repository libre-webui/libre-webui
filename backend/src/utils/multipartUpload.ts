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

import multer from 'multer';

/**
 * Every multipart upload route goes through this factory.
 *
 * Browsers (and Electron, curl, fetch) put the raw UTF-8 bytes of a file's
 * name in the `filename="..."` parameter. Multer hands that parameter to
 * busboy, which decodes it as latin1 unless `defParamCharset` says
 * otherwise, so a Ukrainian "Звіт.pdf" arrived as "Ð\u0097Ð²Ñ\u0096Ñ\u0082.pdf"
 * and was stored and shown that way. Explicit RFC 5987 `filename*=` values
 * carry their own charset and are unaffected.
 */
export const MULTIPART_PARAM_CHARSET = 'utf8';

export const createMultipartUpload = (
  options: multer.Options = {}
): multer.Multer =>
  multer({ ...options, defParamCharset: MULTIPART_PARAM_CHARSET });
