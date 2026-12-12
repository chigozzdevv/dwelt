import type { NativeFeedDeployment, PoolPriceReading } from "../src/index.js";
import { roundedUnits, units } from "./market";
import { Metric } from "./metric";
import { poolLiquidity } from "./native-feed";

export const venues = { "minswap-v2": "Minswap V2", "sundae-v3": "SundaeSwap V3", "wingriders-rapid": "WingRiders Rapid" };
export const participation = { included: "Included", thin: "Low liquidity", inactive: "Inactive", unpriced: "No price",
  eligible: "Waiting for quorum", disagreement: "No agreement", outlier: "Outlier" };

type PoolProps = { feed: NativeFeedDeployment; reading: PoolPriceReading };

function Agreement({ feed, reading }: PoolProps) {
  const rules = feed.aggregation;
  const sources = reading.sources;
  if (!rules || sources?.length !== 2) return null;
  const [a, b] = sources;
  const [low, high] = a.price < b.price ? [a.price, b.price] : [b.price, a.price];
  const spread = low > 0n ? ((high - low) * 10_000n + low / 2n) / low : null;
  const exceeds = low > 0n && (high - low) * 10_000n > low * BigInt(rules.maxSpreadBps);
  return <div className="detail-rows">
    <Metric label="Price difference">
      <span className={exceeds ? "risk-text" : undefined}>{spread === null ? "—" : units(spread, 2) + "%"}</span>
      <span className="spread-limit"> / {units(BigInt(rules.maxSpreadBps), 2)}% max</span>
    </Metric>
    <Metric label="Qualifying pools">{sources.filter(s => s.status === "included").length} of {rules.quorum} required</Metric>
  </div>;
}

export function PoolChecks({ feed, reading, nested }: PoolProps & { nested?: boolean }) {
  const pools = poolLiquidity(feed, reading);
  if (!pools.length) return null;
  const minimum = pools[0].minimum;
  const shared = pools.every(pool => pool.minimum === minimum);
  const Heading = nested ? "h3" : "h2";
  return <section className={nested ? "pool-checks" : "panel pool-checks"}>
    <div className="pool-heading">
      <Heading>Pool liquidity</Heading>
      {shared && minimum != null && <span>Min. {units(BigInt(minimum))} ADA{pools.length > 1 && " per pool"}</span>}
    </div>
    {pools.map(({ protocol, lovelace, minimum }, i) => {
      const name = protocol ? venues[protocol] : "ADA reserve";
      const floor = minimum == null ? null : BigInt(minimum);
      const amount = floor && lovelace < floor && floor - lovelace < 1_000_000n
        ? units(lovelace) : roundedUnits(lovelace, 6, 0);
      return <div className="pool-depth" key={i}>
        <Metric label={name} title={units(lovelace) + " ADA"}>
          {amount} ADA{!shared && floor != null && " / " + units(floor) + " ADA min."}
        </Metric>
        {floor != null && <meter aria-label={name + " liquidity relative to minimum"}
          aria-valuetext={amount + " ADA, minimum " + units(floor) + " ADA"} data-below={lovelace < floor}
          min={0} max={1} value={Math.min(1, Number(lovelace) / Number(floor))} />}
      </div>;
    })}
    <Agreement feed={feed} reading={reading} />
  </section>;
}
