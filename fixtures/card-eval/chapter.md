# Chapter 4. Bounded Buffers

Every queue makes a promise to the code that writes to it. An unbounded queue promises to accept everything, forever, and that is a promise no system can keep. This chapter is about making a smaller promise that you can keep: a buffer with a fixed capacity and a clear rule for what happens when it is full.

A bounded buffer has two parts. The first is its capacity, the most items it will hold. The second is its full policy, the rule it follows when a producer offers an item and there is no room. Choosing a capacity without choosing a policy only moves the failure somewhere you are not looking.

## Latency fails before memory does

Teams usually discover unbounded queues through a memory alarm. By then the damage is old. An unbounded queue is a latency problem long before it is a memory problem.

Recall Little's Law from Chapter 3: the average number of items in a system equals the arrival rate times the average time each item spends there. Turn it around and the time an item waits is the queue length divided by the rate at which the consumer drains it. When arrivals outrun the consumer, the queue grows, and every new item waits behind everything ahead of it.

Most callers do not wait forever. A web client gives up after a few seconds; an upstream service has its own timeout. So an item can sit in the queue long enough that its caller has already given up, and then the consumer does the work anyway. That work is wasted: it costs the same as useful work and helps no one. A queue in this state is busy, full, and useless at once.

Memory exhaustion comes much later, after the system has spent a long time doing wasted work. This is why the age of the oldest item is a better alarm than the length of the queue. Length says how much is waiting; age says whether anyone is still waiting for it.

In 2014 the payments team at a mid-sized online retailer learned this the slow way. A downstream fraud check slowed from 40 to 900 milliseconds during a holiday sale. Their order queue had no limit, and for forty minutes it grew while every dashboard stayed green, because they alerted on memory and CPU. When the memory alarm finally fired, the queue held two hours of orders whose customers had long since closed the page. The team's postmortem had one action item that mattered: alert on the age of the oldest message.

## Three full policies

When a bounded buffer is full, there are three common things it can do with the next item.

Block the producer. The producer waits until the consumer frees a slot. Blocking is the simplest form of backpressure, a signal that travels from the consumer back to the producer telling it to slow down. Blocking is correct when the producer can slow down, such as a batch job reading from a file, because the whole pipeline then runs at the speed of its slowest stage. It is harmful when the producer cannot slow down. A web request handler that blocks is still holding a connection and a user who is waiting, so the slowness turns into timeouts one level up and the problem has only moved.

Drop the new item. The buffer refuses the item that just arrived and keeps everything it has already accepted. This protects work already in progress, which suits orders, payments, and anything where accepted work is a commitment. The producer must be told, so it can retry later or report the failure.

Drop the oldest item. The buffer discards the item that has waited longest to make room for the new one. This favours freshness. It suits telemetry, metrics, and live positions, where a newer reading makes an older one worthless.

| Policy | Protects | Suits | Harmful when |
|---|---|---|---|
| Block | the consumer | producers that can slow down | the producer cannot slow down |
| Drop new | accepted work | orders, payments | the newest item matters most |
| Drop oldest | freshness | telemetry, live data | every item matters |

Deliberately rejecting work to protect the work you have already accepted is called load shedding. Dropping new items is load shedding at the buffer; Chapter 5 covers shedding at the edge of a service.

A related problem is head-of-line blocking, where one slow item at the front holds up everything behind it. Bounded buffers do not cause it, but a blocked producer can make it worse, which is one more reason to keep blocking timeouts short.

## Combining policies

The policies combine. The most useful combination is a short blocking timeout followed by rejection: the producer waits a few milliseconds for space, and if none appears, the item is refused. The short wait absorbs tiny bursts, the kind that clear in a moment, without dropping anything. The rejection sheds load during sustained overload, when waiting longer would only build a queue somewhere else.

Count every rejection. With a bounded buffer the queue length stops growing, so length-based alarms go quiet during exactly the overload you want to see. A rising rejection rate is the earliest honest signal that capacity is short.

```python
def submit(job):
    try:
        queue.put(job, timeout=0.05)
    except Full:
        metrics.incr("shed")
        return Rejected()
```

## Sizing a buffer

Capacity is a latency budget, not a memory budget. Size it from how long a caller will tolerate waiting, using Little's Law:

1. Measure the peak arrival rate the buffer must absorb.
2. Measure the consumer's throughput at that load.
3. Decide the longest wait a caller will tolerate before giving up.
4. Multiply the tolerated wait by the throughput. That is the capacity.
5. Round down, never up.

A buffer sized this way can never hold an item longer than its callers will wait, so nothing it holds is already wasted. Rounding up quietly reintroduces the latency problem the bound was meant to solve.

## Running example: Parcelly

Parcelly, the parcel-tracking service we have followed since Chapter 1, takes 200 scan events per second at peak. Its consumer writes them to the tracking database at 400 per second, and the mobile app gives up on an update after one second. Using the procedure above, the scan buffer gets a capacity of 400.

Create the buffer with the Parcelly CLI:

```
parcelly queue create scans --capacity 400 --policy drop-oldest
```

Then set `PARCELLY_SHED_METRIC=scans.shed` in the service's environment and deploy to the `eu-west-1` region. If you are following along on AWS, note that SQS has no capacity limit of its own; you emulate one by checking `ApproximateNumberOfMessages` before each send.

Scan events are telemetry, so Parcelly drops the oldest. Its delivery-confirmation events are commitments, so they go to a separate buffer that rejects new items and pages a human when the shed count rises.

## Summary

Bound every queue, and choose its full policy on purpose. Unbounded queues fail by latency and wasted work long before they fail by memory, so alarm on the age of the oldest item. Block only when the producer can slow down, drop new items to protect accepted work, and drop old items when freshness matters. Combine a short blocking timeout with rejection, and count the rejections. Size capacity from the wait your callers will tolerate.
