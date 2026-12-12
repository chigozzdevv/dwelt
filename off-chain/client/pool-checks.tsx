import type { NativeFeedDeployment, PoolPriceReading } from "../src/index.js";
import { roundedUnits, units } from "./market";
import { Metric } from "./metric";

export const venues = { "minswap-v2": "Minswap V2", "sundae-v3": "SundaeSwap V3", "wingriders-rapid": "WingRiders Rapid" };
export const participation = { included: "Included", thin: "Low liquidity", inactive: "Inactive", unpriced: "No price",
  eligible: "Waiting for quorum", disagreement: "No agreement", outlier: "Outlier" };

export function PoolChecks({ feed, reading }: { feed: NativeFeedDeployment; reading: PoolPriceReading }) {
  const rules = feed.aggregation;
  const sources = reading.sources;
  if (!rules || !sources || sources.length !== 2) return null;
  const prices = sources.map(s => s.price);
  const [low, high] = prices[0] < prices[1] ? prices : prices.reverse();
  const spread = low > 0n ? ((high - low) * 10_000n + low / 2n) / low : null;
  const limits = [rules.primary, ...rules.additional];
  const minimum = limits[0].minDepth;
  const shared = limits.every(rule => rule.minDepth === minimum);
  const exceeds = low > 0n && (high - low) * 10_000n > low * BigInt(rules.maxSpreadBps);
  return <section className="pool-checks" aria-label="Pool checks">
    <h2>Pool liquidity</h2>
    {sources.map((source, i) => {
      const floor = BigInt(limits[i].minDepth);
      return <div className="pool-depth" key={i}>
        <Metric label={venues[source.protocol]} title={units(source.lovelace) + " ADA"}>
          {roundedUnits(source.lovelace, 6, 0)} ADA{!shared && " / " + units(floor) + " ADA"}
        </Metric>
        <meter aria-label={venues[source.protocol] + " liquidity relative to minimum"} min={0} max={1}
          value={Math.min(1, Number(source.lovelace) / Number(floor))} />
      </div>;
    })}
    <div className="detail-rows">
      {shared && <Metric label="Minimum per pool">{units(BigInt(minimum))} ADA</Metric>}
      <Metric label="Price difference">
        <span className={exceeds ? "risk-text" : undefined}>{spread === null ? "—" : units(spread, 2) + "%"}</span>
      </Metric>
      <Metric label="Maximum difference">{units(BigInt(rules.maxSpreadBps), 2)}%</Metric>
      <Metric label="Qualifying pools">{sources.filter(s => s.status === "included").length} of {rules.quorum} required</Metric>
    </div>
  </section>;
}
