#!/bin/sh
# Rebuilds the Radiance programs in ../bin as WebAssembly (wasm32-wasi).
#
#   sh build.sh                 # Radiance master at the commit used for the shipped files
#   RAD_REF=master sh build.sh  # or any other branch, tag or commit
#
# Needs: git, cmake, make, python3 (pip installs the zig compiler, which brings clang and
# the WASI C library). Takes a few minutes. Nothing outside this folder is changed.
set -e
HERE=$(cd "$(dirname "$0")" && pwd)
WORK="$HERE/work"
REF="${RAD_REF:-488f05bb08b3f176729479e2eb6a1788d826c1dc}"
PROGS="gensky oconv rtrace rpict vwrays rcontrib gendaymtx dctimestep rmtxop evalglare epw2wea"

python3 -m ziglang version >/dev/null 2>&1 || python3 -m pip install --user ziglang
mkdir -p "$WORK/tools"

# compiler wrappers: zig cc for wasm32-wasi, with the POSIX gaps filled by wasi_compat
cat > "$WORK/tools/zcc" <<EOF
#!/bin/sh
exec python3 -m ziglang cc -target wasm32-wasi -O2 -D_WASI_EMULATED_SIGNAL -D_WASI_EMULATED_PROCESS_CLOCKS -D_WASI_EMULATED_GETPID -D_WASI_EMULATED_MMAN -I"$HERE/include" -include "$HERE/include/wasi_compat.h" -Wno-implicit-function-declaration -Wno-int-conversion "\$@"
EOF
printf '#!/bin/sh\nexec python3 -m ziglang ar "$@"\n' > "$WORK/tools/zar"
printf '#!/bin/sh\nexec python3 -m ziglang ranlib "$@"\n' > "$WORK/tools/zranlib"
chmod +x "$WORK/tools/zcc" "$WORK/tools/zar" "$WORK/tools/zranlib"
cat > "$WORK/tools/wasi.cmake" <<EOF
set(CMAKE_SYSTEM_NAME Linux)
set(CMAKE_SYSTEM_PROCESSOR wasm32)
set(CMAKE_C_COMPILER $WORK/tools/zcc)
set(CMAKE_AR $WORK/tools/zar)
set(CMAKE_RANLIB $WORK/tools/zranlib)
set(CMAKE_C_COMPILER_WORKS 1)
set(CMAKE_TRY_COMPILE_TARGET_TYPE STATIC_LIBRARY)
EOF

# stubs and an empty libm (zig's libc already has the maths)
"$WORK/tools/zcc" -c "$HERE/wasi_compat.c" -o "$WORK/wasi_compat.o"
echo 'int wasi_compat_libm = 0;' > "$WORK/libm.c"
"$WORK/tools/zcc" -c "$WORK/libm.c" -o "$WORK/libm.o"
"$WORK/tools/zar" rcs "$WORK/libm.a" "$WORK/libm.o"

# Radiance source (LBNL mirror of the CVS tree) and the small wasm patch
if [ ! -d "$WORK/src/.git" ]; then
  git clone https://github.com/LBNL-ETA/Radiance "$WORK/src"
fi
cd "$WORK/src"
git checkout -q -f "$REF"
git apply "$HERE/radiance-wasm.patch"

mkdir -p "$WORK/out" && cd "$WORK/out"
cmake -S "$WORK/src" -B . -DCMAKE_TOOLCHAIN_FILE="$WORK/tools/wasi.cmake" -DCMAKE_BUILD_TYPE=Release \
  -DBUILD_HEADLESS=ON -DLIB_M="$WORK/libm.a" \
  "-DCMAKE_EXE_LINKER_FLAGS=$WORK/wasi_compat.o -lwasi-emulated-signal -lwasi-emulated-process-clocks -lwasi-emulated-getpid -lwasi-emulated-mman -Wl,-z,stack-size=8388608 -s"
make -j"$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)" $PROGS

for p in $PROGS; do cp "bin/$p" "$HERE/../bin/$p.wasm"; done
ls -l "$HERE/../bin"
echo "Done. Raise BUILD at the top of assets/engine.js (and ?v= on engine.js in assets/app.js) so browsers fetch the new programs."
