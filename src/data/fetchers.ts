/*
 * This Source Code Form is subject to the terms of the Mozilla Public License,
 * v. 2.0. If a copy of the MPL was not distributed with this file, You can
 * obtain one at https://www.bahmni.org/license/mplv2hd.
 *
 * Copyright 2026. Thoughtworks. Thoughtworks is a registered trademark
 * and the Thoughtworks graphic logo is a trademark of Thoughtworks Inc.
 */

import axios from 'axios';
import { HTTP_STATUS, MimeType } from '../constants';
import { BadGatewayError, NotFoundError } from '../errors';
import { request } from '../http/httpClient';
import logger from '../logger';

const MAX_FHIR_PAGES = 100;

type FhirBundle = Record<string, unknown> & {
  resourceType: 'Bundle';
  entry?: unknown[];
  link?: unknown[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isBundle(value: unknown): value is FhirBundle {
  return isRecord(value) && value.resourceType === 'Bundle';
}

function getNextLink(bundle: FhirBundle): string | undefined {
  if (!Array.isArray(bundle.link)) return undefined;

  const next = bundle.link.find(
    (link) =>
      isRecord(link) &&
      link.relation === 'next' &&
      typeof link.url === 'string',
  );

  return isRecord(next) && typeof next.url === 'string' ? next.url : undefined;
}

async function fetchAllFhirPages(
  sourceName: string,
  initialUrl: string,
  initialBundle: FhirBundle,
  authHeaders: Record<string, string>,
): Promise<FhirBundle> {
  const originalOrigin = new URL(initialUrl).origin;
  const visited = new Set<string>([new URL(initialUrl).href]);
  const entries = Array.isArray(initialBundle.entry)
    ? [...initialBundle.entry]
    : [];

  let currentUrl = initialUrl;
  let nextUrl = getNextLink(initialBundle);
  let pagesFetched = 1;

  while (nextUrl) {
    if (pagesFetched >= MAX_FHIR_PAGES) {
      throw new BadGatewayError(
        `FHIR pagination exceeded the ${MAX_FHIR_PAGES}-page limit (${sourceName})`,
      );
    }

    const pageUrl = new URL(nextUrl, currentUrl).href;
    const parsedUrl = new URL(pageUrl);

    if (parsedUrl.origin !== originalOrigin) {
      throw new BadGatewayError(
        `FHIR pagination returned a cross-origin URL (${sourceName})`,
      );
    }

    if (visited.has(pageUrl)) {
      throw new BadGatewayError(
        `FHIR pagination detected a repeated page URL (${sourceName})`,
      );
    }

    visited.add(pageUrl);

    let pageData: unknown;

    try {
      const response = await request(pageUrl, {
        headers: {
          Accept: 'application/fhir+json, application/json',
          ...authHeaders,
        },
        context: sourceName,
      });
      pageData = response.data;
    } catch (err) {
      if (
        axios.isAxiosError(err) &&
        err.response?.status === HTTP_STATUS.BAD_REQUEST
      ) {
        throw new BadGatewayError(
          `FHIR pagination returned HTTP 400 on a subsequent page (${sourceName})`,
        );
      }
      throw err;
    }

    if (!isBundle(pageData)) {
      throw new BadGatewayError(
        `FHIR pagination returned an invalid Bundle (${sourceName})`,
      );
    }

    if (Array.isArray(pageData.entry)) {
      entries.push(...pageData.entry);
    }

    pagesFetched += 1;
    currentUrl = pageUrl;
    nextUrl = getNextLink(pageData);
  }

  initialBundle.entry = entries;

  if (Array.isArray(initialBundle.link)) {
    initialBundle.link = initialBundle.link.filter(
      (link) => !isRecord(link) || link.relation !== 'next',
    );
  }

  logger.info(
    { sourceName, pagesFetched, entriesFetched: entries.length },
    'DataResolver: FHIR pagination completed',
  );

  return initialBundle;
}

export async function fetchJsonSource(
  sourceName: string,
  url: string,
  authHeaders: Record<string, string>,
  paginateFhir = false,
): Promise<unknown> {
  let data: unknown;

  try {
    const response = await request(url, {
      headers: {
        Accept: 'application/fhir+json, application/json',
        ...authHeaders,
      },
      context: sourceName,
    });
    data = response.data;
  } catch (err) {
    if (
      axios.isAxiosError(err) &&
      err.response?.status === HTTP_STATUS.BAD_REQUEST
    ) {
      logger.warn(
        { sourceName, url },
        'DataResolver: 400 response — returning empty Bundle',
      );
      return { resourceType: 'Bundle', entry: [] };
    }
    throw err;
  }

  if (paginateFhir && isBundle(data)) {
    return fetchAllFhirPages(sourceName, url, data, authHeaders);
  }

  return data;
}

export async function fetchImageSource(
  sourceName: string,
  url: string,
  authHeaders: Record<string, string>,
): Promise<string | null> {
  try {
    const response = await request<ArrayBuffer>(url, {
      headers: { Accept: '*/*', ...authHeaders },
      responseType: 'arraybuffer',
      context: sourceName,
    });

    const buffer = Buffer.from(response.data);
    if (buffer.length === 0) {
      logger.info(
        { sourceName },
        'DataResolver: image source empty — no photo',
      );
      return null;
    }

    const contentType =
      (response.headers['content-type'] as string | undefined)?.split(';')[0] ??
      MimeType.JPEG;

    return `data:${contentType};base64,${buffer.toString('base64')}`;
  } catch (err) {
    if (err instanceof NotFoundError) {
      logger.info({ sourceName }, 'DataResolver: image source 404 — no photo');
      return null;
    }
    throw err;
  }
}
