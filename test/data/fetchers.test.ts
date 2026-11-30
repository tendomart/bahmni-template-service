import axios from 'axios';
import { fetchJsonSource } from '@src/data/fetchers';
import { BadGatewayError } from '@src/errors';

jest.mock('axios');
const mockedAxios = jest.mocked(axios);

const BASE = 'http://openmrs:8080/fhir/DiagnosticReport';

function axiosError(status?: number): Error {
  const err = new Error('request failed') as Error & {
    isAxiosError: boolean;
    response?: { status: number; data: unknown };
  };

  err.isAxiosError = true;
  if (status !== undefined) err.response = { status, data: {} };
  return err;
}

function response(data: unknown) {
  return {
    status: 200,
    data,
    headers: {},
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockedAxios.isAxiosError.mockImplementation(
    (err): err is import('axios').AxiosError =>
      !!(err as { isAxiosError?: boolean })?.isAxiosError,
  );
});

describe('fetchJsonSource FHIR pagination', () => {
  it('combines entries from all Bundle pages and preserves first-page metadata', async () => {
    mockedAxios.get
      .mockResolvedValueOnce(
        response({
          resourceType: 'Bundle',
          total: 3,
          entry: [{ resource: { id: 'one' } }],
          link: [
            { relation: 'self', url: BASE },
            { relation: 'next', url: `${BASE}?page=2` },
          ],
        }),
      )
      .mockResolvedValueOnce(
        response({
          resourceType: 'Bundle',
          total: 3,
          entry: [{ resource: { id: 'two' } }, { resource: { id: 'three' } }],
          link: [{ relation: 'self', url: `${BASE}?page=2` }],
        }),
      );

    const result = await fetchJsonSource('reports', BASE, {}, true);

    expect(result).toEqual({
      resourceType: 'Bundle',
      total: 3,
      entry: [
        { resource: { id: 'one' } },
        { resource: { id: 'two' } },
        { resource: { id: 'three' } },
      ],
      link: [{ relation: 'self', url: BASE }],
    });

    expect(mockedAxios.get).toHaveBeenCalledTimes(2);
  });

  it('resolves relative next links and forwards authentication headers', async () => {
    mockedAxios.get
      .mockResolvedValueOnce(
        response({
          resourceType: 'Bundle',
          entry: [],
          link: [{ relation: 'next', url: '?page=2' }],
        }),
      )
      .mockResolvedValueOnce(
        response({
          resourceType: 'Bundle',
          entry: [{ resource: { id: 'two' } }],
        }),
      );

    await fetchJsonSource(
      'reports',
      BASE,
      {
        Authorization: 'Bearer token',
        Cookie: 'JSESSIONID=session-123',
      },
      true,
    );

    expect(mockedAxios.get).toHaveBeenNthCalledWith(
      2,
      `${BASE}?page=2`,
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer token',
          Cookie: 'JSESSIONID=session-123',
        }),
      }),
    );
  });

  it('does not paginate when FHIR pagination is disabled', async () => {
    mockedAxios.get.mockResolvedValueOnce(
      response({
        resourceType: 'Bundle',
        entry: [],
        link: [{ relation: 'next', url: `${BASE}?page=2` }],
      }),
    );

    const result = await fetchJsonSource('restSource', BASE, {}, false);

    expect(result).toHaveProperty('link');
    expect(mockedAxios.get).toHaveBeenCalledTimes(1);
  });

  it('rejects cross-origin next links', async () => {
    mockedAxios.get.mockResolvedValueOnce(
      response({
        resourceType: 'Bundle',
        entry: [],
        link: [{ relation: 'next', url: 'https://example.com/page2' }],
      }),
    );

    await expect(
      fetchJsonSource('reports', BASE, { Authorization: 'secret' }, true),
    ).rejects.toBeInstanceOf(BadGatewayError);

    expect(mockedAxios.get).toHaveBeenCalledTimes(1);
  });

  it('detects repeated page URLs', async () => {
    mockedAxios.get.mockResolvedValueOnce(
      response({
        resourceType: 'Bundle',
        entry: [],
        link: [{ relation: 'next', url: BASE }],
      }),
    );

    await expect(
      fetchJsonSource('reports', BASE, {}, true),
    ).rejects.toBeInstanceOf(BadGatewayError);

    expect(mockedAxios.get).toHaveBeenCalledTimes(1);
  });

  it('fails instead of returning incomplete results when a later page returns HTTP 400', async () => {
    mockedAxios.get
      .mockResolvedValueOnce(
        response({
          resourceType: 'Bundle',
          entry: [{ resource: { id: 'one' } }],
          link: [{ relation: 'next', url: `${BASE}?page=2` }],
        }),
      )
      .mockRejectedValueOnce(axiosError(400));

    await expect(
      fetchJsonSource('reports', BASE, {}, true),
    ).rejects.toBeInstanceOf(BadGatewayError);

    expect(mockedAxios.get).toHaveBeenCalledTimes(2);
  });

  it('retains the existing empty-Bundle behaviour for an initial HTTP 400', async () => {
    mockedAxios.get.mockRejectedValueOnce(axiosError(400));

    await expect(fetchJsonSource('reports', BASE, {}, true)).resolves.toEqual({
      resourceType: 'Bundle',
      entry: [],
    });

    expect(mockedAxios.get).toHaveBeenCalledTimes(1);
  });

  it('rejects a pagination response that is not a Bundle', async () => {
    mockedAxios.get
      .mockResolvedValueOnce(
        response({
          resourceType: 'Bundle',
          entry: [],
          link: [{ relation: 'next', url: `${BASE}?page=2` }],
        }),
      )
      .mockResolvedValueOnce(response({ resourceType: 'Patient', id: 'p1' }));

    await expect(
      fetchJsonSource('reports', BASE, {}, true),
    ).rejects.toBeInstanceOf(BadGatewayError);
  });
});
