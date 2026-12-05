// nginx-rtmp-module statistics: the XML page served by `rtmp_stat all;`,
// usually at /stat.
//
//   <rtmp><uptime>3600</uptime> ...
//     <server><application><name>publish</name><live>
//       <stream><name>live</name><time>120000</time><bw_in>4600000</bw_in>
//         <bw_video>4470000</bw_video> ... <client>...<publishing/><active/></client>
//         <publishing/><active/></stream>
//     </live></application></server></rtmp>
//
// Units, from ngx_rtmp_stat_module.c: `bw_*` bits per second (averaged by the
// module over its bandwidth interval), stream and client `time` ms, server
// `uptime` s. RTMP runs over TCP, so there is no packet loss or RTT to read.
import { child, children, parseXml, textOf } from "./xml.js";
import type { XmlElement } from "./xml.js";
import { PayloadError, num, selectStream } from "./types.js";
import type { Fetched, Instant, PollResult, PublisherStats, ReceiverAdapter, ReceiverSample } from "./types.js";

export interface NginxOptions {
  /** "app/stream" (e.g. "publish/live") or just the stream name. Optional when one stream is publishing. */
  stream?: string;
  /** The stat path; "/stat" by default. */
  path?: string;
}

function isPublishing(stream: XmlElement): boolean {
  if (child(stream, "publishing")) return true;
  return children(stream, "client").some((client) => child(client, "publishing") !== undefined);
}

/** Parse one /stat document into a sample. */
export function parseNginxStat(xml: string, wanted: string | undefined): ReceiverSample {
  const root = parseXml(xml);
  if (root.name !== "rtmp") throw new PayloadError("not an nginx-rtmp stat page (root is not <rtmp>)");
  const streams: Array<[string, XmlElement]> = [];
  for (const server of children(root, "server")) {
    for (const application of children(server, "application")) {
      const app = textOf(application, "name") ?? "";
      for (const stream of children(child(application, "live"), "stream")) {
        streams.push([`${app}/${textOf(stream, "name") ?? ""}`, stream]);
      }
    }
  }
  const candidates = wanted ? streams : streams.filter(([, stream]) => isPublishing(stream));
  const picked = selectStream(candidates, wanted);
  const sample: ReceiverSample = { publisher: null };
  const uptime = num(textOf(root, "uptime"));
  if (uptime !== undefined) sample.clock = uptime;
  if (picked === null || !isPublishing(picked[1])) return sample;

  const stream = picked[1];
  const publisher: PublisherStats = {};
  const bwIn = num(textOf(stream, "bw_in"));
  if (bwIn !== undefined) publisher.bitrateBps = Math.round(bwIn);
  const client = children(stream, "client").find((item) => child(item, "publishing") !== undefined);
  const time = num(textOf(client, "time")) ?? num(textOf(stream, "time"));
  if (time !== undefined) publisher.connectedMs = Math.round(time);
  sample.publisher = publisher;
  return sample;
}

export class NginxAdapter implements ReceiverAdapter {
  readonly kind = "nginx_rtmp" as const;
  private readonly stream: string | undefined;
  private readonly path: string;

  constructor(options: NginxOptions = {}) {
    this.stream = options.stream;
    this.path = options.path ?? "/stat";
  }

  paths(): string[] {
    return [this.path];
  }

  parse(responses: Map<string, Fetched>, _at: Instant): PollResult {
    const response = responses.get(this.path);
    if (response === undefined) return { ok: false, failure: "refused" };
    if (response.status !== 200) return { ok: false, failure: "http_error", httpStatus: response.status };
    try {
      return { ok: true, sample: parseNginxStat(response.text, this.stream) };
    } catch (error) {
      if (error instanceof PayloadError) return { ok: false, failure: error.failure, detail: error.message };
      throw error;
    }
  }
}
