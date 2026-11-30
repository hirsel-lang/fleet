"""The fixed script both clients run. Coordinates are root-window pixels."""
# The drawing client fills this rectangle with this 24-bit colour after a client says ready.
DRAW = (100, 80, 64, 48)
COLOUR = 0x3366CC
# The rectangle both clients read back with GetImage: it straddles the drawn edge.
READ = (90, 70, 40, 30)
# Linux evdev code 30 is KEY_A; X keycodes are evdev codes plus eight.
KEY = 30
BUTTON = 1
MOTION = (200, 150)
