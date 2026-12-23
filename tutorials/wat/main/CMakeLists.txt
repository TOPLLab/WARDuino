set(SOURCE_FILES
        ../../../src/Debug/debugger.cpp
        ../../../src/Debug/debugger-command.cpp
        ../../../src/Debug/debugger-snapshot.cpp
        ../../../src/Debug/debugger-overrides.cpp
        ../../../src/Interpreter/instructions.cpp
        ../../../src/Memory/mem.cpp
        ../../../src/Primitives/idf.cpp
        ../../../src/Utils/macros.cpp
        ../../../src/Utils/sockets.cpp
        ../../../src/Utils/util.cpp
        ../../../src/Utils/util_arduino.cpp
        ../../../src/WARDuino/CallbackHandler.cpp
        ../../../src/WARDuino/WARDuino.cpp
        )

idf_component_register(SRCS "main.cpp" ${SOURCE_FILES} REQUIRES driver)

add_definitions(-DESP=1)

