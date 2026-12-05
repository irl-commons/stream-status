# Single responses

One stats response per file, for the parser tests. The shapes follow each
server's source: irl-srt-server's `/stats` (and the smaller field set older
builds and NOALBS read), MediaMTX's control API in v1.x (`ready`,
`bytesReceived`, `/v3/srtconns/list`) and current releases (`online`,
`inboundBytes`, `/v3/srt/conns/list`), and nginx-rtmp-module's `/stat` page
(including elements some builds add, such as client `port` and `bw_data`, and
a fractional `frame_rate`). Addresses are from the documentation ranges of
RFC 5737; ids are random.
