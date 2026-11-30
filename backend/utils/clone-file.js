import {materialize} from '../storage/materialize.js';

export async function cloneFile(src, dest, {logger, ...options} = {}) {
  const receipt = await materialize(src, dest, options);
  logger?.info?.('Materialized photo', {dest, outcome:receipt.outcome, logicalBytes:receipt.logicalBytes});
  return receipt;
}
