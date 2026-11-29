# Device sail caps

The ocean admits up to eight remote sails on one peer connection. Other ships show pennants. The server advertises its provisional limit when the viewer joins. [Admission limit](../harbour/media/admission.hirsel)

| Device class | Measured remote-sail cap |
| --- | --- |
| Apple Silicon Mac with integrated GPU | UNMEASURED |
| Chrome mobile emulation with 4× CPU throttle (PROXY) | UNMEASURED (PROXY) |
| Real phone | UNMEASURED |

Daytona could not provision the Mac for this run. Qualification requires 32 hulls, a local VM publishing a framebuffer terminal through the SFU, and a hidden tab returned to the foreground. The p95 frame-time targets are 16.7 ms on desktop and 33.3 ms on the phone proxy, with no memory-driven tab reload in either case.

The ocean admits nine ships by default. On a Fly shared-cpu-2x Machine with
4 GiB RAM, 12 moving ships sustained a median 29.90 observed ticks/s over 20 s.
Each device polled snapshots and changed helm once per second. This measures
the world and its private Rooms. The nine-ship limit also fits one publisher
and eight remote screens per viewer. Operators can exercise smaller queues by
writing the desired ship count to `ocean-config/ocean-cap` before startup.
