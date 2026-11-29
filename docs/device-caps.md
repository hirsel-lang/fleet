# Device sail caps

The invite harbour currently admits one remote live sail per viewer. Other ships show pennants. The current limit comes from the number of receiving tracks that Fleet offers and admits. [Browser offer](../web/net/media.js#L74-L94) · [Server admission](../harbour/media/seats.hirsel#L178-L194)

| Device class | Measured remote-sail cap |
| --- | --- |
| Apple Silicon Mac with integrated GPU | UNMEASURED |
| Chrome mobile emulation with 4× CPU throttle (PROXY) | UNMEASURED (PROXY) |
| Real phone | UNMEASURED |

Daytona could not provision the Mac for this run. The current media path also needs concurrent subscriptions to exercise the four- and eight-sail cases. Qualification requires 32 hulls, a local VM publishing a framebuffer terminal through the SFU, and a hidden tab returned to the foreground. The p95 frame-time targets are 16.7 ms on desktop and 33.3 ms on the phone proxy, with no memory-driven tab reload in either case.
