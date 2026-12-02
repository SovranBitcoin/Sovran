import { CocoCoreLogger } from '@/shared/lib/cashu/cocoLogger';
import { cashuLog } from '@/shared/lib/logger';

afterEach(() => jest.restoreAllMocks());

// Coco calls `logger.error('Failed to parse HTTP response', err)` and
// `logger.error('RateLimiter queue task error', err)` with the Error alone.
it('keeps the name and message of an Error passed alone as metadata', () => {
  const error = jest.spyOn(cashuLog, 'error').mockImplementation(() => {});
  jest.spyOn(cashuLog, 'isLevelEnabled').mockReturnValue(true);
  const secret = 'ab'.repeat(32);
  new CocoCoreLogger('test').error(
    'Failed to parse HTTP response',
    new TypeError(`Proof with secret not found: ${secret}`)
  );
  expect(error).toHaveBeenCalledWith('coco.test.failed_to_parse_http_response', {
    error: {
      _kind: 'error',
      name: 'TypeError',
      message: 'Proof with secret not found: <REDACTED:hex32>',
    },
  });
});

it('still flattens a lone plain object into params', () => {
  const info = jest.spyOn(cashuLog, 'info').mockImplementation(() => {});
  jest.spyOn(cashuLog, 'isLevelEnabled').mockReturnValue(true);
  new CocoCoreLogger('test').info('Fetched', { count: 2 });
  expect(info).toHaveBeenCalledWith('coco.test.fetched', { count: 2 });
});
